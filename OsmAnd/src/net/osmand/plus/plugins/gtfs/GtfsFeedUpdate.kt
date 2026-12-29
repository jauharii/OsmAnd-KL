package net.osmand.plus.plugins.gtfs

import android.net.Uri
import android.provider.OpenableColumns
import net.osmand.PlatformUtil
import net.osmand.plus.OsmandApplication
import net.osmand.plus.R
import net.osmand.plus.utils.AndroidUtils
import net.osmand.router.gtfs.GtfsFeedImporter
import net.osmand.router.gtfs.GtfsFeedStore
import net.osmand.router.gtfs.GtfsProgressListener
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * One change of the stored GTFS feeds followed by an index rebuild, on its own thread. The change is
 * all or nothing: when the copy, download or rebuild fails or is cancelled, the zips this update added are
 * deleted, removed or replaced zips are restored and the previous index stays active.
 *
 * [onProgress] and [onDone] run on the UI thread.
 */
class GtfsFeedUpdate(
	private val app: OsmandApplication,
	private val store: GtfsFeedStore,
	private val change: Change,
	private val onProgress: () -> Unit,
	private val onDone: (String) -> Unit
) {

	sealed interface Change {
		class Add(val uris: List<Uri>) : Change
		class AddUrl(val url: String, val name: String?) : Change
		class SyncUrls(val feedName: String? = null) : Change
		class Remove(val name: String) : Change
		object Rebuild : Change
	}

	private class DownloadedStream(
		private val conn: HttpURLConnection,
		val input: InputStream,
		val contentLength: Long,
		val contentDisposition: String?,
		val finalUrl: String
	) : Closeable {
		override fun close() {
			try {
				input.close()
			} finally {
				conn.disconnect()
			}
		}
	}

	private val log = PlatformUtil.getLog(GtfsFeedUpdate::class.java)

	@Volatile
	private var cancelled = false

	/** What is going on, for display. */
	@Volatile
	var stage: String = ""
		private set

	/** 0..100 while the index is built, -1 while copying, downloading or removing. */
	@Volatile
	var percent: Int = -1
		private set

	fun cancel() {
		cancelled = true
	}

	fun start() {
		Thread({ run() }, "GtfsFeedUpdate").start()
	}

	private fun setStage(text: String, pct: Int) {
		if (text != stage || pct != percent) {
			stage = text
			percent = pct
			app.runInUIThread { onProgress() }
		}
	}

	private fun run() {
		val added = ArrayList<File>()
		val replaced = ArrayList<String>()
		var staged: String? = null
		val message = try {
			when (change) {
				is Change.Add -> copy(change.uris, added)
				is Change.AddUrl -> downloadNew(change.url, change.name, added)
				is Change.SyncUrls -> {
					if (!syncUrls(change.feedName, replaced)) {
						app.runInUIThread { onDone(app.getString(R.string.gtfs_no_url_feeds)) }
						return
					}
				}
				is Change.Remove -> {
					setStage(app.getString(R.string.gtfs_stage_removing, change.name), -1)
					if (!store.stageRemoval(change.name)) {
						throw IOException(change.name)
					}
					staged = change.name
				}
				Change.Rebuild -> Unit
			}
			setStage(app.getString(R.string.gtfs_stage_building, ""), 0)
			val report = store.rebuild(object : GtfsProgressListener {
				override fun onProgress(stage: String, percent: Int) {
					setStage(app.getString(R.string.gtfs_stage_building, stage), percent)
				}

				override fun isCancelled() = cancelled
			})
			staged?.let { store.finishRemoval(it, true) }
			replaced.forEach { store.finishReplace(it, true) }
			success(report)
		} catch (e: IOException) {
			undo(added, replaced, staged)
			describe(e)
		} catch (e: OutOfMemoryError) {
			undo(added, replaced, staged)
			app.getString(R.string.gtfs_work_out_of_memory)
		} catch (e: RuntimeException) {
			log.error("GTFS update failed", e)
			undo(added, replaced, staged)
			app.getString(R.string.gtfs_work_failed, e.toString())
		}
		app.runInUIThread { onDone(message) }
	}

	private fun undo(added: List<File>, replaced: List<String>, staged: String?) {
		added.forEach {
			it.delete()
			try {
				store.clearFeedUrl(it.name)
			} catch (e: IOException) {
				log.warn("Cannot clear URL for ${it.name}", e)
			}
		}
		replaced.forEach { store.finishReplace(it, false) }
		staged?.let { store.finishRemoval(it, false) }
	}

	private fun copy(uris: List<Uri>, added: MutableList<File>) {
		store.deleteLeftovers()
		for ((i, uri) in uris.withIndex()) {
			val (name, size) = describe(uri)
			setStage(app.getString(R.string.gtfs_stage_copying, name, i + 1, uris.size), -1)
			val input = try {
				app.contentResolver.openInputStream(uri)
			} catch (e: Exception) {
				throw IOException(app.getString(R.string.gtfs_work_cannot_read, name), e)
			} ?: throw IOException(app.getString(R.string.gtfs_work_cannot_read, name))
			input.use { added.add(store.addFeed(name, it, size) { cancelled }) }
		}
	}

	private fun downloadNew(rawUrl: String, customName: String?, added: MutableList<File>) {
		store.deleteLeftovers()
		val label = customName?.trim()?.takeIf { it.isNotEmpty() } ?: rawUrl
		setStage(app.getString(R.string.gtfs_stage_downloading, label), -1)
		try {
			openUrlStream(rawUrl).use { dl ->
				val displayName = customName?.trim()?.takeIf { it.isNotEmpty() }
					?: GtfsFeedStore.safeNameFromUrl(dl.finalUrl, dl.contentDisposition)
				val saved = store.addFeed(displayName, dl.input, dl.contentLength) { cancelled }
				added.add(saved)
				store.setFeedUrl(saved.name, rawUrl.trim())
			}
		} catch (e: GtfsFeedStore.CancelledException) {
			throw e
		} catch (e: IOException) {
			if (e.message?.startsWith("Not enough free space") == true) {
				throw e
			}
			throw IOException(app.getString(R.string.gtfs_work_download_failed, label, e.message ?: e.toString()), e)
		}
	}

	private fun syncUrls(feedName: String?, replaced: MutableList<String>): Boolean {
		store.deleteLeftovers()
		val targets = store.listUrlFeeds().filter { feedName == null || it.name == feedName }
		if (targets.isEmpty()) {
			return false
		}
		for ((i, feed) in targets.withIndex()) {
			setStage(app.getString(R.string.gtfs_stage_downloading_n, feed.name, i + 1, targets.size), -1)
			val sourceUrl = feed.sourceUrl ?: continue
			try {
				openUrlStream(sourceUrl).use { dl ->
					store.stageReplace(feed.name, dl.input, dl.contentLength) { cancelled }
					replaced.add(feed.name)
				}
			} catch (e: GtfsFeedStore.CancelledException) {
				throw e
			} catch (e: IOException) {
				if (e.message?.startsWith("Not enough free space") == true) {
					throw e
				}
				throw IOException(app.getString(R.string.gtfs_work_download_failed, feed.name, e.message ?: e.toString()), e)
			}
		}
		return true
	}

	private fun openUrlStream(rawUrl: String): DownloadedStream {
		var current = URL(rawUrl.trim())
		for (hop in 0..MAX_REDIRECTS) {
			if (cancelled) {
				throw GtfsFeedStore.CancelledException()
			}
			val scheme = current.protocol.lowercase()
			if (scheme != "http" && scheme != "https") {
				throw IOException("Unsupported URL scheme: $scheme")
			}
			val conn = (current.openConnection() as HttpURLConnection).apply {
				instanceFollowRedirects = false
				connectTimeout = CONNECT_TIMEOUT_MS
				readTimeout = READ_TIMEOUT_MS
				setRequestProperty("User-Agent", "OsmAnd")
				setRequestProperty("Accept", "application/zip, application/octet-stream, */*")
			}
			val code = try {
				conn.responseCode
			} catch (e: IOException) {
				conn.disconnect()
				throw e
			}
			if (code == HttpURLConnection.HTTP_MOVED_PERM ||
				code == HttpURLConnection.HTTP_MOVED_TEMP ||
				code == HttpURLConnection.HTTP_SEE_OTHER ||
				code == 307 || code == 308
			) {
				val location = conn.getHeaderField("Location")
				conn.disconnect()
				if (location.isNullOrBlank()) {
					throw IOException("HTTP $code without Location header")
				}
				current = URL(current, location)
				continue
			}
			if (code != HttpURLConnection.HTTP_OK) {
				conn.disconnect()
				throw IOException("HTTP $code")
			}
			return DownloadedStream(
				conn = conn,
				input = conn.inputStream,
				contentLength = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull() ?: -1L,
				contentDisposition = conn.getHeaderField("Content-Disposition"),
				finalUrl = current.toString()
			)
		}
		throw IOException("Too many redirects")
	}

	/** Display name and size of a document; the size is -1 when the provider does not say. */
	private fun describe(uri: Uri): Pair<String, Long> {
		var name = uri.lastPathSegment ?: "feed"
		var size = -1L
		try {
			app.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
				?.use { c ->
					if (c.moveToFirst()) {
						c.getString(0)?.let { name = it }
						if (!c.isNull(1)) {
							size = c.getLong(1)
						}
					}
				}
		} catch (e: RuntimeException) {
			log.warn("Cannot query $uri", e)
		}
		return name to size
	}

	private fun describe(e: IOException): String {
		val text = e.message ?: e.toString()
		return when {
			e is GtfsFeedStore.CancelledException || (e as? GtfsFeedImporter.ImportException)?.isCancelled == true ->
				app.getString(R.string.gtfs_work_cancelled)
			text.startsWith("Out of memory") -> app.getString(R.string.gtfs_work_out_of_memory)
			text.startsWith("Not enough free space") -> app.getString(R.string.gtfs_work_no_space, text)
			else -> app.getString(R.string.gtfs_work_failed, text)
		}
	}

	private fun success(report: GtfsFeedImporter.Report?): String {
		if (report == null) {
			return app.getString(R.string.gtfs_work_index_removed)
		}
		val sb = StringBuilder(
			app.getString(R.string.gtfs_work_done, report.stops, report.trips, AndroidUtils.formatSize(app, report.fileSize))
		)
		if (report.tripsSkipped > 0) {
			sb.append('\n').append(app.getString(R.string.gtfs_work_done_skipped, report.tripsSkipped))
		}
		return sb.toString()
	}

	companion object {
		private const val MAX_REDIRECTS = 5
		private const val CONNECT_TIMEOUT_MS = 30_000
		private const val READ_TIMEOUT_MS = 60_000
	}
}
