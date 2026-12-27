package com.manicdolphin.biblio

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * JS -> native calls. Every call is async: AndroidBridge.invoke(id, method, argsJson)
 * runs on a worker thread and answers with Native._done(id, resultJson) on the UI thread.
 */
class NativeBridge(private val act: MainActivity, private val web: WebView) {
    private val pool = Executors.newFixedThreadPool(4)
    private val main = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun invoke(id: String, method: String, args: String) {
        pool.execute {
            val res = JSONObject()
            try {
                val r = dispatch(method, JSONObject(args))
                res.put("ok", true)
                res.put("r", r ?: JSONObject.NULL)
            } catch (e: Throwable) {
                res.put("ok", false)
                res.put("err", e.message ?: e.toString())
            }
            val js = "window.Native&&Native._done(" + JSONObject.quote(id) + "," + JSONObject.quote(res.toString()) + ")"
            main.post { web.evaluateJavascript(js, null) }
        }
    }

    private fun js(code: String) { main.post { web.evaluateJavascript(code, null) } }

    private fun dispatch(m: String, a: JSONObject): Any? = when (m) {
        "hasAccess" -> Environment.isExternalStorageManager()
        "requestAccess" -> { main.post { act.requestAllFiles() }; true }
        "roots" -> roots()
        "listDir" -> listDir(File(a.getString("path")))
        "scanBooks" -> scanBooks(a.getJSONArray("folders"), a.optBoolean("skipHidden", true))
        "exists" -> { val arr = a.getJSONArray("paths"); JSONArray().also { o -> for (i in 0 until arr.length()) o.put(File(arr.getString(i)).exists()) } }
        "stat" -> { val f = File(a.getString("path")); JSONObject().put("exists", f.exists()).put("size", f.length()).put("mtime", f.lastModified()) }
        "readText" -> File(a.getString("path")).readText()
        "writeText" -> {
            // write beside, then swap in, so a sync app never picks up a half-written file
            val f = File(a.getString("path")); f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, "." + f.name + ".tmp")
            tmp.writeText(a.getString("text"))
            if (!tmp.renameTo(f)) { f.writeText(a.getString("text")); tmp.delete() }
            true
        }
        "http" -> http(a.getString("url"), a.optBoolean("binary", false))
        "epubWrite" -> epubWrite(File(a.getString("path")), a.getJSONArray("files"))
        "mkdirs" -> {
            val d = File(a.getString("path"))
            if (d.exists() && !d.isDirectory) throw IOException("A file called “${d.name}” is already there")
            if (!d.isDirectory && !d.mkdirs()) throw IOException("Could not make the folder “${d.name}”")
            true
        }
        "move" -> move(File(a.getString("from")), File(a.getString("to")))
        "delete" -> { val f = File(a.getString("path")); if (f.exists() && !f.delete()) throw IOException("Could not delete ${f.name}"); true }
        "rmdirIfEmpty" -> { var d: File? = File(a.getString("path")); val stop = a.optString("stopAt", ""); while (d != null && d.absolutePath != stop && d.isDirectory && (d.list()?.isEmpty() == true)) { d.delete(); d = d.parentFile }; true }
        "openUrl" -> { val u = a.getString("url"); main.post { act.openExternal(u) }; true }
        "processText" -> processText(a.getString("text"))
        "share" -> { val t = a.getString("text"); main.post { act.share(t) }; true }
        "fingerprint" -> fingerprint(File(a.getString("path")))
        "deviceName" -> (android.provider.Settings.Global.getString(act.contentResolver, "device_name") ?: "${Build.MANUFACTURER} ${Build.MODEL}")
        "launchPath" -> { val p = act.pendingPath; act.pendingPath = null; p ?: "" }
        "immersive" -> { val on = a.getBoolean("on"); main.post { act.immersive(on) }; true }
        "keepAwake" -> { val on = a.getBoolean("on"); main.post { act.keepScreen(on) }; true }
        "volumeKeys" -> { act.volumeKeys = a.getBoolean("on"); true }
        "brightness" -> { val v = a.getDouble("value"); main.post { act.brightness(v.toFloat()) }; true }
        // PDF
        "pdfInfo" -> pdfInfo(File(a.getString("path")))
        "pdfText" -> pdfText(File(a.getString("path")), a.getInt("page"))
        "pdfSearch" -> pdfSearch(File(a.getString("path")), a.getString("q"), a.optInt("max", 500))
        // read aloud
        "ttsInit" -> ttsInit()
        "ttsSpeak" -> ttsSpeak(a)
        "ttsStop" -> { tts?.stop(); wake(false); true }
        "ttsIdle" -> { wake(false); true }
        else -> throw IllegalArgumentException("Unknown method $m")
    }

    // ---------------------------------------------------------------- files
    private fun roots(): JSONArray {
        val out = JSONArray()
        val primary = Environment.getExternalStorageDirectory().absolutePath
        out.put(JSONObject().put("name", "Phone").put("path", primary))
        for (d in act.getExternalFilesDirs(null)) {
            if (d == null) continue
            val p = d.absolutePath
            val i = p.indexOf("/Android/")
            if (i <= 0) continue
            val root = p.substring(0, i)
            if (root == primary) continue
            out.put(JSONObject().put("name", "SD card").put("path", root))
        }
        return out
    }

    private fun isBook(n: String) = n.endsWith(".epub", true) || n.endsWith(".pdf", true)

    private fun listDir(d: File): JSONObject {
        val list = d.listFiles() ?: throw IOException("Cannot open ${d.absolutePath}")
        val dirs = JSONArray(); val books = JSONArray()
        for (f in list) {
            if (f.isDirectory) dirs.put(f.name)
            else if (isBook(f.name)) books.put(JSONArray().put(f.name).put(f.length()).put(f.lastModified()))
        }
        return JSONObject().put("dirs", dirs).put("books", books)
    }

    private fun scanBooks(folders: JSONArray, skipHidden: Boolean): JSONArray {
        val out = JSONArray()
        val seen = HashSet<String>()
        val androidDir = File(Environment.getExternalStorageDirectory(), "Android").absolutePath
        for (i in 0 until folders.length()) {
            val stack = ArrayDeque<File>()
            stack.addLast(File(folders.getString(i)))
            while (stack.isNotEmpty()) {
                val d = stack.removeLast()
                val list = d.listFiles() ?: continue
                for (f in list) {
                    if (skipHidden && f.name.startsWith(".")) continue
                    if (f.isDirectory) { if (f.absolutePath != androidDir && f.name != ".BiblioBin") stack.addLast(f) }
                    else if (isBook(f.name) && seen.add(f.absolutePath)) out.put(JSONArray().put(f.absolutePath).put(f.length()).put(f.lastModified()))
                }
            }
        }
        return out
    }

    private fun http(url: String, binary: Boolean): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 12000
            conn.readTimeout = 20000
            conn.setRequestProperty("User-Agent", "Biblio/1.0 (Android e-book reader; https://github.com/manicdolphin/biblio)")
            val code = conn.responseCode
            val stream = if (code >= 400) conn.errorStream else conn.inputStream
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            val o = JSONObject().put("status", code).put("type", conn.contentType ?: "")
            return if (binary) o.put("b64", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)) else o.put("text", bytes.toString(Charsets.UTF_8))
        } finally { conn.disconnect() }
    }

    /**
     * Rewrites an EPUB with some entries replaced or added: files = [{name, text | b64}].
     * mimetype stays first and uncompressed; a copy of the original is kept in the app's backups folder.
     */
    private fun epubWrite(f: File, files: JSONArray): JSONObject {
        val repl = HashMap<String, ByteArray>()
        for (i in 0 until files.length()) {
            val o = files.getJSONObject(i)
            repl[o.getString("name")] = if (o.has("b64")) android.util.Base64.decode(o.getString("b64"), android.util.Base64.DEFAULT) else o.getString("text").toByteArray(Charsets.UTF_8)
        }
        val tmp = File(f.parentFile, "." + f.name + ".bibtmp")
        java.util.zip.ZipFile(f).use { zin ->
            java.util.zip.ZipOutputStream(java.io.FileOutputStream(tmp)).use { zout ->
                fun put(name: String, data: ByteArray, stored: Boolean) {
                    val e = java.util.zip.ZipEntry(name)
                    if (stored) { val crc = java.util.zip.CRC32(); crc.update(data); e.method = java.util.zip.ZipEntry.STORED; e.size = data.size.toLong(); e.compressedSize = data.size.toLong(); e.crc = crc.value }
                    zout.putNextEntry(e); zout.write(data); zout.closeEntry()
                }
                val mt = zin.getEntry("mimetype")
                put("mimetype", mt?.let { e -> zin.getInputStream(e).use { it.readBytes() } } ?: "application/epub+zip".toByteArray(), true)
                for (e in zin.entries()) {
                    if (e.name == "mimetype" || e.isDirectory) continue
                    val data = repl.remove(e.name) ?: zin.getInputStream(e).use { it.readBytes() }
                    put(e.name, data, false)
                }
                for ((name, data) in repl) put(name, data, false)
            }
        }
        // keep the previous version (last 30) in case something goes wrong
        val bdir = File(act.filesDir, "backups"); bdir.mkdirs()
        f.copyTo(File(bdir, "${System.currentTimeMillis()}-${f.name}"), overwrite = true)
        bdir.listFiles()?.sortedByDescending { it.name }?.drop(30)?.forEach { it.delete() }
        if (!f.delete() || !tmp.renameTo(f)) { tmp.delete(); throw IOException("Could not replace ${f.name}") }
        return JSONObject().put("size", f.length()).put("mtime", f.lastModified())
    }

    /** Content fingerprint that survives renames and moves: SHA-1 of the size and three 64 KB samples. */
    private fun fingerprint(f: File): String {
        val md = java.security.MessageDigest.getInstance("SHA-1")
        RandomAccessFile(f, "r").use { r ->
            val len = r.length()
            md.update(len.toString().toByteArray())
            val n = 65536
            for (start in listOf(0L, maxOf(0L, len / 2 - n / 2), maxOf(0L, len - n))) {
                val size = minOf(n.toLong(), len - start).toInt()
                if (size <= 0) continue
                val b = ByteArray(size); r.seek(start); r.readFully(b); md.update(b)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }.substring(0, 24)
    }

    private fun move(from: File, to: File): JSONObject {
        if (!from.isFile) throw IOException("File not found: ${from.name}")
        val caseOnly = from.absolutePath != to.absolutePath && from.absolutePath.equals(to.absolutePath, ignoreCase = true)
        if (to.exists() && !caseOnly) throw IOException("${to.name} already exists")
        to.parentFile?.mkdirs()
        if (caseOnly) { val t = File(from.parentFile, from.name + ".bibcase"); if (!from.renameTo(t) || !t.renameTo(to)) throw IOException("Rename failed") }
        else if (!from.renameTo(to)) {
            from.copyTo(to)
            if (to.length() != from.length()) { to.delete(); throw IOException("Copy failed") }
            from.delete()
        }
        return JSONObject().put("size", to.length()).put("mtime", to.lastModified())
    }

    /** Hands a word to installed dictionary / translate apps ("Process text" targets). */
    private fun processText(text: String): Boolean {
        val i = Intent(Intent.ACTION_PROCESS_TEXT).setType("text/plain")
            .putExtra(Intent.EXTRA_PROCESS_TEXT, text).putExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, true)
        val apps = act.packageManager.queryIntentActivities(i, 0)
        if (apps.isEmpty()) return false
        main.post { try { act.startActivity(Intent.createChooser(i, "Look up “$text”").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) } catch (e: Exception) { } }
        return true
    }

    // ---------------------------------------------------------------- PDF
    private fun pdfInfo(f: File): JSONObject {
        val sizes = JSONArray()
        val n = FsServer.withPdf(f) { r ->
            for (i in 0 until r.pageCount) r.openPage(i).use { p -> sizes.put(JSONArray().put(p.width).put(p.height)) }
            r.pageCount
        }
        return JSONObject().put("pages", n).put("sizes", sizes).put("title", pdfTitle(f) ?: "").put("text", Build.VERSION.SDK_INT >= 35)
    }

    /** /Title from the document info dictionary, when it is stored uncompressed (usual for most PDFs). */
    private fun pdfTitle(f: File): String? {
        RandomAccessFile(f, "r").use { r ->
            val len = r.length()
            for ((start, size) in listOf(Pair(0L, minOf(len, 65536L)), Pair(maxOf(0L, len - 262144L), minOf(len, 262144L)))) {
                val b = ByteArray(size.toInt()); r.seek(start); r.readFully(b)
                val s = String(b, Charsets.ISO_8859_1)
                var idx = s.lastIndexOf("/Title")
                while (idx >= 0) {
                    var p = idx + 6
                    while (p < s.length && s[p] == ' ') p++
                    if (p < s.length && s[p] == '(') {
                        val sb = StringBuilder(); var depth = 0; p++
                        while (p < s.length) {
                            val c = s[p]
                            if (c == '\\' && p + 1 < s.length) {
                                val n = s[p + 1]
                                when (n) { 'n' -> sb.append('\n'); 'r' -> {}; 't' -> sb.append(' '); '(' , ')', '\\' -> sb.append(n)
                                    in '0'..'7' -> { var e = p + 1; var v = 0; while (e < s.length && e < p + 4 && s[e] in '0'..'7') { v = v * 8 + (s[e] - '0'); e++ }; sb.append(v.toChar()); p = e - 2 }
                                    else -> sb.append(n) }
                                p += 2; continue
                            }
                            if (c == '(') depth++
                            if (c == ')') { if (depth == 0) break; depth-- }
                            sb.append(c); p++
                        }
                        val raw = sb.toString()
                        val t = if (raw.length >= 2 && raw[0] == '\u00FE' && raw[1] == '\u00FF') String(raw.substring(2).toByteArray(Charsets.ISO_8859_1), Charsets.UTF_16BE) else raw
                        if (t.isNotBlank()) return t.trim()
                    } else if (p < s.length && s[p] == '<') {
                        val e = s.indexOf('>', p)
                        if (e > p) {
                            val hex = s.substring(p + 1, e).filter { it.isLetterOrDigit() }
                            val bytes = ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
                            val t = if (bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte()) String(bytes, 2, bytes.size - 2, Charsets.UTF_16BE) else String(bytes, Charsets.ISO_8859_1)
                            if (t.isNotBlank()) return t.trim()
                        }
                    }
                    idx = s.lastIndexOf("/Title", idx - 1)
                }
            }
        }
        return null
    }

    // Android 15 (API 35) added text access to PdfRenderer; called by reflection so older SDK stubs still compile.
    private fun pdfText(f: File, page: Int): String {
        if (Build.VERSION.SDK_INT < 35) throw IOException("Reading PDF text needs Android 15 or newer")
        return FsServer.withPdf(f) { r ->
            r.openPage(page).use { p ->
                val list = p.javaClass.getMethod("getTextContents").invoke(p) as List<*>
                list.joinToString("\n") { it!!.javaClass.getMethod("getText").invoke(it) as String }
            }
        }
    }

    private fun pdfSearch(f: File, q: String, max: Int): JSONArray {
        if (Build.VERSION.SDK_INT < 35) throw IOException("Searching PDFs needs Android 15 or newer")
        val out = JSONArray()
        FsServer.withPdf(f) { r ->
            for (i in 0 until r.pageCount) {
                if (out.length() >= max) break
                r.openPage(i).use { p ->
                    val hits = p.javaClass.getMethod("searchText", String::class.java).invoke(p, q) as List<*>
                    if (hits.isEmpty()) return@use
                    val text = (p.javaClass.getMethod("getTextContents").invoke(p) as List<*>).joinToString("\n") { it!!.javaClass.getMethod("getText").invoke(it) as String }
                    for (h in hits) {
                        val start = h!!.javaClass.getMethod("getTextStartIndex").invoke(h) as Int
                        val rects = JSONArray()
                        for (rf in h.javaClass.getMethod("getBounds").invoke(h) as List<*>) {
                            val rr = rf as android.graphics.RectF
                            rects.put(JSONArray().put(rr.left / p.width).put(rr.top / p.height).put(rr.right / p.width).put(rr.bottom / p.height))
                        }
                        val a = (start - 60).coerceAtLeast(0); val b = (start + q.length + 60).coerceAtMost(text.length)
                        out.put(JSONObject().put("page", i).put("rects", rects).put("before", if (a < start && start <= text.length) text.substring(a, start) else "")
                            .put("match", if (start + q.length <= text.length) text.substring(start, start + q.length) else q)
                            .put("after", if (start + q.length < b) text.substring(start + q.length, b) else ""))
                        if (out.length() >= max) break
                    }
                }
            }
        }
        return out
    }

    // ---------------------------------------------------------------- read aloud
    @Volatile private var tts: TextToSpeech? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private fun wake(on: Boolean) {
        main.post {
            if (on) {
                if (wakeLock == null) wakeLock = (act.getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "biblio:tts")
                if (wakeLock?.isHeld != true) wakeLock?.acquire(3 * 60 * 60 * 1000L)
            } else if (wakeLock?.isHeld == true) wakeLock?.release()
        }
    }

    private fun ttsInit(): JSONObject {
        if (tts == null) {
            val latch = CountDownLatch(1)
            var status = TextToSpeech.ERROR
            main.post {
                tts = TextToSpeech(act) { s -> status = s; latch.countDown() }
                tts!!.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String) = js("window.TTS&&TTS._ev('start'," + JSONObject.quote(id) + ")")
                    override fun onDone(id: String) = js("window.TTS&&TTS._ev('done'," + JSONObject.quote(id) + ")")
                    @Deprecated("Deprecated in Java")
                    override fun onError(id: String) = js("window.TTS&&TTS._ev('error'," + JSONObject.quote(id) + ")")
                    override fun onStop(id: String, interrupted: Boolean) = js("window.TTS&&TTS._ev('stop'," + JSONObject.quote(id) + ")")
                    override fun onRangeStart(id: String, start: Int, end: Int, frame: Int) = js("window.TTS&&TTS._ev('range'," + JSONObject.quote(id) + ",$start,$end)")
                })
            }
            latch.await(10, TimeUnit.SECONDS)
            if (status != TextToSpeech.SUCCESS) { tts?.shutdown(); tts = null; throw IOException("Text-to-speech is not available. Install or enable a speech engine in Android settings.") }
        }
        val t = tts!!
        val voices = JSONArray()
        try {
            (t.voices ?: emptySet<Voice>()).sortedWith(compareBy({ it.locale.toLanguageTag() }, { it.name })).forEach { v ->
                voices.put(JSONObject().put("name", v.name).put("lang", v.locale.toLanguageTag()).put("label", v.locale.displayName)
                    .put("quality", v.quality).put("network", v.isNetworkConnectionRequired).put("installed", !v.features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)))
            }
        } catch (e: Exception) { }
        return JSONObject().put("voices", voices).put("voice", t.voice?.name ?: t.defaultVoice?.name ?: "")
    }

    private fun ttsSpeak(a: JSONObject): Boolean {
        val t = tts ?: run { ttsInit(); tts!! }
        t.setSpeechRate(a.optDouble("rate", 1.0).toFloat())
        t.setPitch(a.optDouble("pitch", 1.0).toFloat())
        val vn = a.optString("voice", "")
        if (vn.isNotEmpty() && t.voice?.name != vn) t.voices?.firstOrNull { it.name == vn }?.let { t.voice = it }
        val items = a.getJSONArray("items")
        var flush = a.optBoolean("flush", false)
        for (i in 0 until items.length()) {
            val it = items.getJSONObject(i)
            t.speak(it.getString("text"), if (flush) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, Bundle(), it.getString("id"))
            flush = false
        }
        wake(true)
        return true
    }
}
