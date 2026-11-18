/* 仅托管版注册离线资源；用户选择的文档不进入缓存。 */
(function () {
  'use strict';
  var inline = document.querySelector('meta[name="pt-inline"]');
  if (window.PTNative || (inline && inline.content === '1')) return;
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  var button = document.querySelector('#installPwa');
  var status = document.querySelector('#pwaStatus');
  var offline = document.querySelector('#offlineStatus');
  var prompt = null;
  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    prompt = event;
    if (button) button.hidden = false;
  });
  if (button) button.addEventListener('click', async function () {
    if (!prompt) return;
    var request = prompt;
    prompt = null;
    button.hidden = true;
    await request.prompt();
    var choice = await request.userChoice;
    if (status) status.textContent = choice.outcome === 'accepted' ? '已提交安装，请查看浏览器提示。' : '已取消安装，仍可正常在线使用。';
  });
  window.addEventListener('appinstalled', function () {
    if (button) button.hidden = true;
    if (status) status.textContent = '已安装，可从系统应用列表打开。';
  });
  navigator.serviceWorker.register('sw.js').then(function () {
    return navigator.serviceWorker.ready;
  }).then(function () {
    if (offline) offline.textContent = '离线资源已就绪；仅缓存程序，不保存你选择的文档。';
  }).catch(function () {
    if (offline) offline.textContent = '未能准备离线资源，请保持联网，或下载离线 HTML。';
  });
})();
