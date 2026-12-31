package com.manicdolphin.biblio

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.util.zip.ZipFile

/**
 * Serves book data to the web UI through intercepted requests:
 *   /fs/raw?p=PATH                    the file itself (Range supported)
 *   /fs/book/<ID>/<entry path>        a file inside an EPUB (ID = base64url of the EPUB's path), so relative links work
 *   /fs/zipinfo?p=PATH                "name\tsize" lines for every entry in an EPUB, or a status saying why not
 *   /fs/pdfpage?p=PATH&i=N&w=PX       page N of a PDF rendered to JPEG, PX wide
 */
object FsServer {

    fun handle(u: Uri, headers: Map<String, String>): WebResourceResponse {
        val path = u.path ?: ""
        return try {
            when {
                path.startsWith("/fs/book/") -> bookEntry(path.removePrefix("/fs/book/"))
                path == "/fs/raw" -> raw(File(u.getQueryParameter("p")!!), headers)
                path == "/fs/zipinfo" -> zipInfo(File(u.getQueryParameter("p")!!))
                path == "/fs/pdfpage" -> pdfPage(File(u.getQueryParameter("p")!!), u.getQueryParameter("i")!!.toInt(), (u.getQueryParameter("w") ?: "1000").toInt())
                else -> text(404, "not found")
            }
        } catch (e: Exception) {
            text(500, e.toString())
        }
    }

    private fun text(code: Int, msg: String) = WebResourceResponse(
        "text/plain", "utf-8", code, if (code == 200) "OK" else "Error",
        mapOf("Cache-Control" to "no-store", "Access-Control-Allow-Origin" to "*"), ByteArrayInputStream(msg.toByteArray())
    )

    // ---------------------------------------------------------------- EPUB (zip)
    private val zips = object : LinkedHashMap<String, Pair<Long, ZipFile>>(4, 0.75f, true) {
        override fun removeEldestEntry(e: MutableMap.MutableEntry<String, Pair<Long, ZipFile>>?): Boolean {
            if (size > 4) { try { e?.value?.second?.close() } catch (x: Exception) { }; return true }
            return false
        }
    }

    @Synchronized
    fun zip(f: File): ZipFile {
        val k = f.absolutePath
        val c = zips[k]
        if (c != null && c.first == f.lastModified()) return c.second
        c?.second?.let { try { it.close() } catch (e: Exception) { } }
        val z = ZipFile(f)
        zips[k] = Pair(f.lastModified(), z)
        return z
    }

    private fun bookEntry(rest: String): WebResourceResponse {
        val slash = rest.indexOf('/')
        if (slash < 0) return text(400, "bad path")
        val book = String(Base64.decode(rest.substring(0, slash), Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING), Charsets.UTF_8)
        val name = Uri.decode(rest.substring(slash + 1))
        val z = zip(File(book))
        val e = z.getEntry(name) ?: z.entries().asSequence().firstOrNull { it.name.equals(name, ignoreCase = true) } ?: return text(404, "not in book: $name")
        val bytes = synchronized(this) { z.getInputStream(e).use { it.readBytes() } }
        return WebResourceResponse(mimeOf(name), null, 200, "OK",
            mapOf("Cache-Control" to "max-age=3600", "Content-Length" to bytes.size.toString()), ByteArrayInputStream(bytes))
    }

    // 404 = not there, 422 = empty, 415 = not a readable zip, so the page can say which
    private fun zipInfo(f: File): WebResourceResponse {
        if (!f.exists()) return text(404, "missing")
        if (f.length() == 0L) return text(422, "empty")
        val z = try { zip(f) } catch (e: java.util.zip.ZipException) { return text(415, "damaged") }
        val sb = StringBuilder()
        synchronized(this) { for (e in z.entries()) if (!e.isDirectory) sb.append(e.name).append('\t').append(e.size).append('\n') }
        return WebResourceResponse("text/plain", "utf-8", 200, "OK", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(sb.toString().toByteArray()))
    }

    fun mimeOf(name: String) = when (name.substringAfterLast('.', "").lowercase()) {
        "xhtml", "xht" -> "application/xhtml+xml"
        "html", "htm" -> "text/html"
        "css" -> "text/css"
        "jpg", "jpeg" -> "image/jpeg"
        "png" -> "image/png"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "svg" -> "image/svg+xml"
        "xml", "opf", "ncx" -> "application/xml"
        "ttf" -> "font/ttf"
        "otf" -> "font/otf"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        "js" -> "text/javascript"
        "mp3" -> "audio/mpeg"
        "pdf" -> "application/pdf"
        "epub" -> "application/epub+zip"
        else -> "application/octet-stream"
    }

    // ---------------------------------------------------------------- PDF
    class Pdf(val file: File, val mtime: Long, val fd: ParcelFileDescriptor, val r: PdfRenderer)
    private val pdfs = object : LinkedHashMap<String, Pdf>(4, 0.75f, true) {
        override fun removeEldestEntry(e: MutableMap.MutableEntry<String, Pdf>?): Boolean {
            if (size > 3) { try { e?.value?.r?.close(); e?.value?.fd?.close() } catch (x: Exception) { }; return true }
            return false
        }
    }

    /** PdfRenderer allows one open page at a time per document, so every use goes through here. */
    fun <T> withPdf(f: File, block: (PdfRenderer) -> T): T {
        val pdf = synchronized(pdfs) {
            val k = f.absolutePath
            var p = pdfs[k]
            if (p == null || p.mtime != f.lastModified()) {
                p?.let { try { it.r.close(); it.fd.close() } catch (e: Exception) { } }
                val fd = ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY)
                p = Pdf(f, f.lastModified(), fd, PdfRenderer(fd))
                pdfs[k] = p
            }
            p
        }
        return synchronized(pdf) { block(pdf.r) }
    }

    private fun pdfPage(f: File, i: Int, w0: Int): WebResourceResponse {
        val w = w0.coerceIn(64, 4096)
        val jpg = withPdf(f) { r ->
            r.openPage(i).use { page ->
                val h = (w.toDouble() * page.height / page.width).toInt().coerceAtLeast(1)
                val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                bmp.eraseColor(Color.WHITE)
                page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                val out = ByteArrayOutputStream()
                bmp.compress(Bitmap.CompressFormat.JPEG, 88, out)
                bmp.recycle()
                out.toByteArray()
            }
        }
        return WebResourceResponse("image/jpeg", null, 200, "OK", mapOf("Cache-Control" to "max-age=600", "Content-Length" to jpg.size.toString()), ByteArrayInputStream(jpg))
    }

    // ---------------------------------------------------------------- raw file
    private fun raw(f: File, headers: Map<String, String>): WebResourceResponse {
        val len = f.length()
        val h = mutableMapOf("Accept-Ranges" to "bytes", "Cache-Control" to "no-store")
        val range = headers.entries.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value
        if (range != null) {
            val m = Regex("bytes=(\\d*)-(\\d*)").find(range)
            if (m != null) {
                val start = m.groupValues[1].toLongOrNull() ?: 0L
                val end = (m.groupValues[2].toLongOrNull() ?: (len - 1)).coerceAtMost(len - 1)
                if (start in 0..end) {
                    val fis = FileInputStream(f)
                    fis.channel.position(start)
                    h["Content-Range"] = "bytes $start-$end/$len"
                    h["Content-Length"] = (end - start + 1).toString()
                    return WebResourceResponse(mimeOf(f.name), null, 206, "Partial Content", h, Bounded(fis, end - start + 1))
                }
            }
        }
        h["Content-Length"] = len.toString()
        return WebResourceResponse(mimeOf(f.name), null, 200, "OK", h, FileInputStream(f))
    }

    private class Bounded(private val src: InputStream, private var left: Long) : InputStream() {
        override fun read(): Int { if (left <= 0) return -1; val r = src.read(); if (r >= 0) left--; return r }
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (left <= 0) return -1
            val n = src.read(b, off, minOf(len.toLong(), left).toInt())
            if (n > 0) left -= n
            return n
        }
        override fun close() = src.close()
    }
}
