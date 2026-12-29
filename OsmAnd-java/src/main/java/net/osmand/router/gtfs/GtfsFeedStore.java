package net.osmand.router.gtfs;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.function.BooleanSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The imported GTFS zips and the index built from all of them, kept in one directory:
 * {@code feeds/NAME.zip}, {@code sources.properties} (optional URL per feed) and {@code gtfs.index}.
 * The zips are kept so the index can be rebuilt (after a format change, or when a feed is removed)
 * without asking for the files again.
 * <p>
 * Not thread safe: the caller runs one change at a time.
 */
public final class GtfsFeedStore {

	public static final String INDEX_NAME = "gtfs.index";
	private static final String FEEDS_DIR = "feeds";
	private static final String SOURCES_FILE = "sources.properties";
	private static final String PART_SUFFIX = ".part";
	private static final String REMOVED_SUFFIX = ".removed";
	private static final String BACKUP_SUFFIX = ".backup";
	private static final byte[] ZIP_MAGIC = {'P', 'K', 3, 4};
	/** Slack on top of the zip size, so a copy does not take the last free megabyte. */
	private static final long SPACE_MARGIN = 16L << 20;
	private static final Pattern CD_FILENAME_STAR = Pattern.compile("filename\\*\\s*=\\s*UTF-8''([^;]+)", Pattern.CASE_INSENSITIVE);
	private static final Pattern CD_FILENAME = Pattern.compile("filename\\s*=\\s*\"?([^\";]+)\"?", Pattern.CASE_INSENSITIVE);

	/** An imported zip. */
	public static final class Feed {
		public final String name;
		public final long sizeBytes, modifiedMillis;
		public final String sourceUrl;

		Feed(File f, String sourceUrl) {
			this.name = f.getName();
			this.sizeBytes = f.length();
			this.modifiedMillis = f.lastModified();
			this.sourceUrl = sourceUrl;
		}
	}

	/** The copy was stopped by the user. */
	public static final class CancelledException extends IOException {
		public CancelledException() {
			super("Import cancelled");
		}
	}

	private final File dir;

	public GtfsFeedStore(File dir) {
		this.dir = dir;
	}

	public File getIndexFile() {
		return new File(dir, INDEX_NAME);
	}

	public boolean hasIndex() {
		return getIndexFile().isFile();
	}

	private File feedsDir() {
		return new File(dir, FEEDS_DIR);
	}

	private File sourcesFile() {
		return new File(dir, SOURCES_FILE);
	}

	public List<Feed> listFeeds() {
		File[] files = feedsDir().listFiles((d, n) -> n.endsWith(".zip"));
		if (files == null) {
			return Collections.emptyList();
		}
		Arrays.sort(files);
		Map<String, String> urls = listFeedUrls();
		List<Feed> res = new ArrayList<>();
		for (File f : files) {
			if (f.isFile()) {
				res.add(new Feed(f, urls.get(f.getName())));
			}
		}
		return res;
	}

	/** Lists only feeds that are linked to an open-data URL for syncing. */
	public List<Feed> listUrlFeeds() {
		List<Feed> res = new ArrayList<>();
		for (Feed f : listFeeds()) {
			if (f.sourceUrl != null && !f.sourceUrl.isEmpty()) {
				res.add(f);
			}
		}
		return res;
	}

	/** Returns the linked source URL for a stored feed name, or null if local-only. */
	public String getFeedUrl(String name) {
		if (name == null || name.isEmpty()) {
			return null;
		}
		return listFeedUrls().get(name);
	}

	/** Returns a snapshot mapping stored feed file names to their linked source URLs. */
	public Map<String, String> listFeedUrls() {
		File file = sourcesFile();
		if (!file.isFile()) {
			return Collections.emptyMap();
		}
		Properties props = new Properties();
		try (BufferedReader reader = Files.newBufferedReader(file.toPath(), StandardCharsets.UTF_8)) {
			props.load(reader);
		} catch (IOException e) {
			return Collections.emptyMap();
		}
		Map<String, String> res = new LinkedHashMap<>();
		for (String key : props.stringPropertyNames()) {
			String value = props.getProperty(key);
			if (value != null && !value.trim().isEmpty()) {
				res.put(key, value.trim());
			}
		}
		return res;
	}

	/** Links a stored feed file name to a source URL for future updates. */
	public void setFeedUrl(String name, String url) throws IOException {
		if (name == null || name.isEmpty()) {
			throw new IOException("Feed name must not be empty");
		}
		String trimmed = url == null ? "" : url.trim();
		if (trimmed.isEmpty()) {
			clearFeedUrl(name);
			return;
		}
		Properties props = loadProperties();
		props.setProperty(name, trimmed);
		saveProperties(props);
	}

	/** Removes any stored URL mapping for the given feed name. */
	public void clearFeedUrl(String name) throws IOException {
		if (name == null || name.isEmpty()) {
			return;
		}
		File file = sourcesFile();
		if (!file.isFile()) {
			return;
		}
		Properties props = loadProperties();
		if (props.remove(name) != null) {
			saveProperties(props);
		}
	}

	private Properties loadProperties() {
		Properties props = new Properties();
		File file = sourcesFile();
		if (file.isFile()) {
			try (BufferedReader reader = Files.newBufferedReader(file.toPath(), StandardCharsets.UTF_8)) {
				props.load(reader);
			} catch (IOException e) {
				// Start from an empty map if the metadata file cannot be read.
			}
		}
		return props;
	}

	private void saveProperties(Properties props) throws IOException {
		if (!dir.isDirectory() && !dir.mkdirs()) {
			throw new IOException("Cannot create " + dir);
		}
		File file = sourcesFile();
		if (props.isEmpty()) {
			Files.deleteIfExists(file.toPath());
			return;
		}
		File tmp = new File(dir, SOURCES_FILE + PART_SUFFIX);
		try (BufferedWriter writer = Files.newBufferedWriter(tmp.toPath(), StandardCharsets.UTF_8)) {
			props.store(writer, "GTFS feed source URLs");
		}
		Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
	}

	private void clearFeedUrlQuietly(String name) {
		try {
			clearFeedUrl(name);
		} catch (IOException e) {
			// Best-effort metadata cleanup after deleting the zip.
		}
	}

	/**
	 * Deletes what an interrupted change leaves behind, for example when the app is killed: half copied zips,
	 * the temporary files of an index build, and a feed that was set aside for removal or replacement is put back.
	 * Call it only while no change is running.
	 */
	public void deleteLeftovers() {
		File[] files = feedsDir().listFiles();
		if (files != null) {
			for (File f : files) {
				String n = f.getName();
				if (n.endsWith(PART_SUFFIX)) {
					f.delete();
				} else if (n.endsWith(REMOVED_SUFFIX)) {
					String name = n.substring(0, n.length() - REMOVED_SUFFIX.length());
					f.renameTo(new File(feedsDir(), name));
				} else if (n.endsWith(BACKUP_SUFFIX)) {
					String name = n.substring(0, n.length() - BACKUP_SUFFIX.length());
					try {
						Files.move(f.toPath(), new File(feedsDir(), name).toPath(), StandardCopyOption.REPLACE_EXISTING);
					} catch (IOException e) {
						// Leave backup in place if restore fails so data is not lost.
					}
				}
			}
		}
		File[] temps = dir.listFiles((d, n) -> n.startsWith(INDEX_NAME + ".tmp"));
		if (temps != null) {
			for (File f : temps) {
				f.delete();
			}
		}
	}

	/**
	 * A safe file name for a display name given by a document provider: no path parts, only letters, digits,
	 * dot, dash and underscore, and a .zip ending.
	 */
	public static String safeName(String displayName) {
		String n = displayName == null ? "" : displayName.trim();
		int slash = Math.max(n.lastIndexOf('/'), n.lastIndexOf('\\'));
		n = n.substring(slash + 1);
		if (n.toLowerCase(Locale.ROOT).endsWith(".zip")) {
			n = n.substring(0, n.length() - 4);
		}
		n = n.replaceAll("[^A-Za-z0-9._-]", "_").replaceAll("^\\.+", "");
		if (n.length() > 80) {
			n = n.substring(0, 80);
		}
		return (n.isEmpty() ? "feed" : n) + ".zip";
	}

	/**
	 * Derives a safe {@code .zip} feed name from a download URL and optional HTTP {@code Content-Disposition}
	 * header. Prefers the header filename, then meaningful query parameters (such as {@code category=}),
	 * then a non-generic path segment, falling back to host plus path.
	 */
	public static String safeNameFromUrl(String url, String contentDisposition) {
		if (contentDisposition != null && !contentDisposition.trim().isEmpty()) {
			Matcher star = CD_FILENAME_STAR.matcher(contentDisposition);
			if (star.find()) {
				try {
					String decoded = URLDecoder.decode(star.group(1).trim(), StandardCharsets.UTF_8.name());
					if (!decoded.trim().isEmpty()) {
						return safeName(decoded);
					}
				} catch (Exception e) {
					// Fall through to plain filename or URL.
				}
			}
			Matcher plain = CD_FILENAME.matcher(contentDisposition);
			if (plain.find()) {
				String raw = plain.group(1).trim();
				if (!raw.isEmpty()) {
					return safeName(raw);
				}
			}
		}
		if (url == null || url.trim().isEmpty()) {
			return safeName("feed");
		}
		try {
			URI uri = URI.create(url.trim());
			String query = uri.getRawQuery();
			if (query != null && !query.isEmpty()) {
				String[] preferredKeys = {"category", "dataset", "feed", "file", "name", "agency"};
				Map<String, String> params = new LinkedHashMap<>();
				for (String pair : query.split("&")) {
					int eq = pair.indexOf('=');
					if (eq > 0 && eq < pair.length() - 1) {
						String k = URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8.name())
								.toLowerCase(Locale.ROOT);
						String v = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8.name()).trim();
						if (!v.isEmpty()) {
							params.put(k, v);
						}
					}
				}
				for (String key : preferredKeys) {
					String v = params.get(key);
					if (v != null && !v.isEmpty()) {
						return safeName(v);
					}
				}
			}
			String path = uri.getPath();
			String last = "";
			if (path != null && !path.isEmpty()) {
				int slash = path.lastIndexOf('/');
				last = slash >= 0 ? path.substring(slash + 1) : path;
			}
			String lower = last.toLowerCase(Locale.ROOT);
			String bare = lower.endsWith(".zip") ? lower.substring(0, lower.length() - 4) : lower;
			boolean generic = bare.isEmpty() || "download".equals(bare) || "gtfs".equals(bare)
					|| "prasarana".equals(bare) || "export".equals(bare) || "file".equals(bare);
			if (!generic) {
				return safeName(last);
			}
			String host = uri.getHost();
			if (host != null && !host.isEmpty()) {
				return safeName(last.isEmpty() ? host : host + "_" + last);
			}
			return safeName(last);
		} catch (Exception e) {
			return safeName(url);
		}
	}

	/**
	 * Copies a feed into the store under a name derived from displayName (a number is added if the name is
	 * taken; importing the same name again does not overwrite). Fails before copying if the volume is too
	 * small for expectedSize (pass -1 when unknown) and after copying if the data is not a zip. The cancel flag
	 * is polled between blocks.
	 */
	public File addFeed(String displayName, InputStream in, long expectedSize, BooleanSupplier cancelled)
			throws IOException {
		File feeds = feedsDir();
		ensureFeedsDir(feeds);
		checkFreeSpace(feeds, expectedSize);
		File target = uniqueTarget(safeName(displayName));
		File part = writeZipPart(feeds, target.getName(), displayName, in, cancelled);
		Files.move(part.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
		return target;
	}

	/**
	 * First half of an atomic replacement for URL-synced feeds: writes the new zip to a temporary file,
	 * backs up the existing zip as {@code .backup}, and moves the new zip into place. Follow with
	 * {@link #finishReplace(String, boolean)} once the index rebuild succeeds or fails.
	 */
	public File stageReplace(String existingName, InputStream in, long expectedSize, BooleanSupplier cancelled)
			throws IOException {
		if (!containsFeed(existingName)) {
			throw new IOException("Feed not found: " + existingName);
		}
		File feeds = feedsDir();
		checkFreeSpace(feeds, expectedSize);
		File target = new File(feeds, existingName);
		File backup = new File(feeds, existingName + BACKUP_SUFFIX);
		File part = writeZipPart(feeds, existingName, existingName, in, cancelled);
		if (backup.exists() && !backup.delete()) {
			part.delete();
			throw new IOException("Cannot clear previous backup for " + existingName);
		}
		Files.move(target.toPath(), backup.toPath(), StandardCopyOption.REPLACE_EXISTING);
		try {
			Files.move(part.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
		} catch (IOException e) {
			try {
				Files.move(backup.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
			} catch (IOException restoreErr) {
				e.addSuppressed(restoreErr);
			}
			part.delete();
			throw e;
		}
		return target;
	}

	/** Completes or rolls back a replacement started by {@link #stageReplace}. */
	public void finishReplace(String existingName, boolean commit) {
		File target = new File(feedsDir(), existingName);
		File backup = new File(feedsDir(), existingName + BACKUP_SUFFIX);
		if (commit) {
			backup.delete();
		} else if (backup.isFile()) {
			try {
				Files.move(backup.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
			} catch (IOException e) {
				// Leave backup so deleteLeftovers() can retry on next startup.
			}
		}
	}

	private boolean containsFeed(String name) {
		if (name == null || name.isEmpty()) {
			return false;
		}
		for (Feed f : listFeeds()) {
			if (f.name.equals(name)) {
				return true;
			}
		}
		return false;
	}

	private static void ensureFeedsDir(File feeds) throws IOException {
		if (!feeds.isDirectory() && !feeds.mkdirs()) {
			throw new IOException("Cannot create " + feeds);
		}
	}

	private static void checkFreeSpace(File feeds, long expectedSize) throws IOException {
		if (expectedSize > 0) {
			long free = feeds.getUsableSpace();
			if (free < expectedSize + SPACE_MARGIN) {
				throw new IOException("Not enough free space to copy the feed: need " + ((expectedSize + SPACE_MARGIN) >> 20)
						+ " MB, have " + (free >> 20) + " MB");
			}
		}
	}

	private static File writeZipPart(File feeds, String targetName, String displayName,
	                                 InputStream in, BooleanSupplier cancelled) throws IOException {
		File part = new File(feeds, targetName + PART_SUFFIX);
		boolean ok = false;
		try (OutputStream out = Files.newOutputStream(part.toPath())) {
			byte[] buf = new byte[1 << 16];
			byte[] head = new byte[4];
			int headLen = 0;
			int n;
			while ((n = in.read(buf)) > 0) {
				if (cancelled != null && cancelled.getAsBoolean()) {
					throw new CancelledException();
				}
				for (int i = 0; i < n && headLen < 4; i++) {
					head[headLen++] = buf[i];
				}
				out.write(buf, 0, n);
			}
			if (headLen < 4 || !Arrays.equals(head, ZIP_MAGIC)) {
				throw new IOException(displayName + ": not a zip file");
			}
			ok = true;
		} finally {
			if (!ok) {
				part.delete();
			}
		}
		return part;
	}

	private File uniqueTarget(String name) {
		File f = new File(feedsDir(), name);
		String base = name.substring(0, name.length() - 4);
		for (int i = 2; f.exists(); i++) {
			f = new File(feedsDir(), base + "-" + i + ".zip");
		}
		return f;
	}

	/** Deletes one zip by the name listed in {@link #listFeeds()}. Does not touch the index. */
	public boolean removeFeed(String name) {
		if (containsFeed(name)) {
			boolean deleted = new File(feedsDir(), name).delete();
			if (deleted) {
				clearFeedUrlQuietly(name);
			}
			return deleted;
		}
		return false;
	}

	/**
	 * First half of a removal that can be undone: the zip is set aside and no longer listed. Follow with
	 * {@link #finishRemoval} once the index has been rebuilt without it (commit) or the rebuild failed (undo).
	 */
	public boolean stageRemoval(String name) {
		if (containsFeed(name)) {
			return new File(feedsDir(), name).renameTo(new File(feedsDir(), name + REMOVED_SUFFIX));
		}
		return false;
	}

	public void finishRemoval(String name, boolean commit) {
		File aside = new File(feedsDir(), name + REMOVED_SUFFIX);
		if (commit) {
			aside.delete();
			clearFeedUrlQuietly(name);
		} else {
			aside.renameTo(new File(feedsDir(), name));
		}
	}

	/**
	 * Builds the index from all stored zips and swaps it in atomically; the previous index stays in place if
	 * this fails. With no zips left the index is deleted and null is returned.
	 */
	public GtfsFeedImporter.Report rebuild(GtfsProgressListener progress) throws IOException {
		List<File> zips = new ArrayList<>();
		for (Feed f : listFeeds()) {
			zips.add(new File(feedsDir(), f.name));
		}
		if (zips.isEmpty()) {
			Files.deleteIfExists(getIndexFile().toPath());
			return null;
		}
		return new GtfsFeedImporter(progress).importFeeds(zips, getIndexFile());
	}
}
