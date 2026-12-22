(function () {
    "use strict";

    // زرار الواتساب العايم بيفتح لوحة يختار منها العميل: خدمة العملاء والحجز، أو الشكاوي والمقترحات
    var toggle = document.getElementById("waToggle");
    var panel = document.getElementById("waPanel");
    if (!toggle || !panel) return;

    function isOpen() { return !panel.hidden; }

    function open() {
        panel.hidden = false;
        void panel.offsetWidth; // reflow عشان الأنيميشن يشتغل بعد ما العنصر يظهر
        panel.classList.add("open");
        toggle.classList.add("active");
        toggle.setAttribute("aria-expanded", "true");
        var first = panel.querySelector(".wa-option");
        if (first) first.focus({ preventScroll: true });
    }

    function close(returnFocus) {
        if (!isOpen()) return;
        panel.classList.remove("open");
        panel.hidden = true;
        toggle.classList.remove("active");
        toggle.setAttribute("aria-expanded", "false");
        if (returnFocus) toggle.focus({ preventScroll: true });
    }

    toggle.addEventListener("click", function (e) {
        e.preventDefault();
        if (isOpen()) close(false); else open();
    });

    panel.addEventListener("click", function (e) {
        if (e.target.closest("[data-wa-close]")) close(true);
        else if (e.target.closest(".wa-option")) close(false);
    });

    document.addEventListener("click", function (e) {
        if (isOpen() && !panel.contains(e.target) && !toggle.contains(e.target)) close(false);
    });

    document.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && isOpen()) close(true);
    });
})();
