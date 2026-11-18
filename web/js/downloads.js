/* 下载地址由部署时的真实发布清单提供；不猜测其他平台的 URL。 */
(function () {
  'use strict';
  if (!/^https?:$/.test(location.protocol)) return;
  fetch('release-links.json').then(function (r) {
    if (!r.ok) throw new Error('下载清单尚未发布');
    return r.json();
  }).then(function (data) {
    var platforms = ['win', 'mac', 'linux'];
    platforms.forEach(function (platform) {
      var links = (data.downloads || []).filter(function (item) {
        return item.platform === platform && /^https:\/\//.test(item.url);
      });
      if (!links.length) return;
      var box = document.querySelector('[data-platform="' + platform + '"]');
      box.textContent = '';
      links.forEach(function (item) {
        var a = document.createElement('a');
        a.className = 'download-link';
        a.href = item.url;
        a.textContent = item.label;
        a.rel = 'noopener';
        box.appendChild(a);
      });
    });
  }).catch(function () { /* 保留页面上的可用性说明。 */ });
})();
