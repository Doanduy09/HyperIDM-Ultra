package com.doanduy.duytai.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.webkit.*
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import com.doanduy.duytai.core.FormatCatalog

class WebSnifferActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var urlBar: EditText

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0A0E17"))
        }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(16, 24, 16, 12)
        }
        urlBar = EditText(this).apply {
            setText("https://ipsw.me/")
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#111827"))
            setPadding(16, 12, 16, 12)
            isSingleLine = true
        }
        val goBtn = Button(this).apply {
            text = "Đi"
            setBackgroundColor(Color.parseColor("#0284C7"))
            setTextColor(Color.WHITE)
            setOnClickListener {
                val u = urlBar.text.toString().trim()
                val normalized = if (u.contains("://")) u else "https://$u"
                if (isAllowedHttpUrl(normalized)) {
                    webView.loadUrl(normalized)
                } else {
                    Toast.makeText(this@WebSnifferActivity, "Chỉ hỗ trợ liên kết http:// hoặc https://", Toast.LENGTH_SHORT).show()
                }
            }
        }
        topBar.addView(urlBar, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        topBar.addView(goBtn)
        root.addView(topBar)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val u = request?.url?.toString() ?: return true
                    if (!isAllowedHttpUrl(u)) return true
                    if (isInterceptableDownload(u)) {
                        returnCapturedUrl(u)
                        return true
                    }
                    return false
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    urlBar.setText(url ?: "")
                }
            }
            setDownloadListener { url, _, _, _, _ ->
                if (!url.isNullOrBlank() && isAllowedHttpUrl(url)) returnCapturedUrl(url)
            }
        }
        root.addView(webView, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        webView.loadUrl("https://ipsw.me/")
    }

    override fun onDestroy() {
        runCatching {
            webView.stopLoading()
            webView.loadUrl("about:blank")
            webView.removeAllViews()
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun isAllowedHttpUrl(url: String): Boolean {
        val scheme = runCatching { Uri.parse(url).scheme?.lowercase() }.getOrNull()
        return scheme == "http" || scheme == "https"
    }

    private fun isInterceptableDownload(url: String): Boolean {
        if (Regex("""^https?://(www\.)?ipsw\.me/download/[^/]+/[^/?#]+""", RegexOption.IGNORE_CASE).containsMatchIn(url)) {
            return true
        }
        val lastSeg = runCatching { Uri.parse(url).lastPathSegment }.getOrNull() ?: return false
        val dot = lastSeg.lastIndexOf('.')
        if (dot <= 0 || dot >= lastSeg.length - 1) return false
        val ext = lastSeg.substring(dot + 1)
        return FormatCatalog.isDownloadableExtension(ext)
    }

    private fun returnCapturedUrl(url: String) {
        val cookie = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull()
        val ua = runCatching { webView.settings.userAgentString }.getOrNull()
        val ref = runCatching { webView.url }.getOrNull()
        val data = Intent()
            .putExtra(RESULT_URL, url)
            .putExtra(RESULT_COOKIE, cookie ?: "")
            .putExtra(RESULT_USER_AGENT, ua ?: "")
            .putExtra(RESULT_REFERER, ref ?: "")
        setResult(RESULT_OK, data)
        finish()
    }

    companion object {
        const val RESULT_URL = "captured_url"
        const val RESULT_COOKIE = "captured_cookie"
        const val RESULT_USER_AGENT = "captured_user_agent"
        const val RESULT_REFERER = "captured_referer"
    }
}
