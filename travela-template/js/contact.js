(function () {
    "use strict";

    // فورم صفحة التواصل: بيبعت الرسالة للسيرفر، ولو ماتبعتتش بيعرض على العميل يبعتها واتساب
    var form = document.getElementById("contactForm");
    if (!form) return;

    var isLocal = location.hostname === "localhost" || location.hostname === "127.0.0.1";
    var API = window.MH_API_BASE || (isLocal ? "http://localhost:4001" : "");
    var WHATSAPP = "201060300200";
    var TIMEOUT_MS = 30000;

    var button = document.getElementById("contactSubmit");
    var status = document.getElementById("contactStatus");
    var whatsapp = document.getElementById("contactWhatsApp");
    var sending = false;

    function t(key) { return window.MH_T ? window.MH_T(key) : key; }
    function field(id) { return document.getElementById(id); }
    function value(id) { return field(id).value.trim(); }

    form.noValidate = true; // رسايل الخطأ بتاعتنا مترجمة بلغة الموقع بدل رسايل المتصفح

    function show(kind, key) {
        status.className = "contact-status" + (kind ? " is-" + kind : "");
        status.textContent = key ? t(key) : "";
    }

    // بنغير النص جوه نفس الـ text node عشان ترجمة الصفحة (enhancements.js) تفضل ماسكاه
    function buttonText(key) { button.firstChild.nodeValue = t(key); }

    function clearInvalid() {
        form.querySelectorAll("[aria-invalid]").forEach(function (f) { f.removeAttribute("aria-invalid"); });
    }

    function invalid(id, key) {
        show("error", key);
        field(id).setAttribute("aria-invalid", "true");
        field(id).focus();
    }

    function offerWhatsApp(data) {
        // لينك الواتساب بيقف لو طويل قوي - الرسالة كاملة فاضلة في الفورم
        var message = data.message.length > 1000 ? data.message.slice(0, 1000) + "…" : data.message;
        var text = "Hi Aqua Trip! I'm " + data.name + " (" + data.email + ").\n" +
            (data.subject ? data.subject + "\n" : "") + "\n" + message;
        whatsapp.href = "https://wa.me/" + WHATSAPP + "?text=" + encodeURIComponent(text);
        whatsapp.hidden = false;
    }

    function send(data) {
        var controller = window.AbortController ? new AbortController() : null;
        var timer = controller && setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
        return fetch(API + "/api/contact", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data),
            signal: controller ? controller.signal : undefined,
        }).then(function (res) { return res.status; }, function () { return 0; })
            .then(function (code) { clearTimeout(timer); return code; });
    }

    form.addEventListener("input", function (e) { e.target.removeAttribute("aria-invalid"); });

    form.addEventListener("submit", function (e) {
        e.preventDefault();
        if (sending) return;
        clearInvalid();
        whatsapp.hidden = true;

        var data = {
            name: value("name"), email: value("email"), subject: value("subject"),
            message: value("message"), website: field("contactWebsite").value,
        };
        if (!data.name) return invalid("name", "Please enter your name.");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) return invalid("email", "Please enter a valid email address.");
        if (!data.message) return invalid("message", "Please write your message.");

        sending = true;
        button.disabled = true;
        buttonText("Sending…");
        show("", "");

        send(data).then(function (code) {
            sending = false;
            button.disabled = false;
            buttonText("Send Message");
            if (code === 201) {
                form.reset();
                show("ok", "Thank you! We received your message and will reply to your email.");
            } else {
                show("error", code === 429
                    ? "You've sent several messages. Wait 10 minutes, or write to us on WhatsApp."
                    : "We couldn't send your message. Please send it to us on WhatsApp.");
                offerWhatsApp(data);
            }
            status.focus({ preventScroll: true });
            status.scrollIntoView({ block: "nearest" });
        });
    });
})();
