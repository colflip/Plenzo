// 按需加载 html2canvas（214KB），避免在 dashboard 首屏同步阻塞。
// 用法：await loadHtml2canvas()  →  window.html2canvas 可用。
// 返回 Promise<boolean>（成功 true / 失败 false），失败时调用侧自行降级提示。
(function() {
    var SCRIPT_SRC = '/js/libs/html2canvas.min.js';
    var CDN_SRC = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
    var CDN_INTEGRITY = 'sha384-ZZZ1pncU3bQe8y31yfZdMFdSpttDoPmOZg2wguVK9almUodir1PghgT0eY7Mrty8H';

    function loadFrom(src, integrity) {
        return new Promise(function(resolve, reject) {
            var script = document.createElement('script');
            script.src = src;
            if (integrity) {
                script.crossOrigin = 'anonymous';
                script.integrity = integrity;
            }
            script.onload = function() { resolve(); };
            script.onerror = function() { reject(new Error('load failed: ' + src)); };
            document.head.appendChild(script);
        });
    }

    // 并发调用共享同一个加载 Promise，避免两次导出各拉一份。
    var pending = null;

    window.loadHtml2canvas = function() {
        if (window.html2canvas) return Promise.resolve(true);
        if (pending) return pending;
        pending = loadFrom(SCRIPT_SRC, null).catch(function() {
            return loadFrom(CDN_SRC, CDN_INTEGRITY);
        }).then(function() {
            var ok = typeof window.html2canvas === 'function';
            if (!ok) pending = null;
            return ok;
        });
        return pending;
    };

    // 刻意不在这里自动调用：脚本本身加载 ≠ 需要截图。只有导出路径在用时才 await。
})();
