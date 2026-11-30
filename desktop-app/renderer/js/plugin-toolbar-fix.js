/* 2026-11-24 插件工具链活动栏按钮修复
 * 问题：app.js 里 .plugin-activity-btn 的处理逻辑嵌在某个初始化分支内，
 *       实测点击 9 个工具链按钮（Arduino/ESP-IDF 等）完全无反应（无异常、无弹窗、active 不变）。
 * 方案：本文件独立全局作用域实现——捕获阶段拦截点击，打开自包含的插件详情弹窗，
 *       不依赖 app.js 内任何局部函数。
 */
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function pluginMeta(pid) {
    var ps = window.PluginSystem;
    var all = [];
    try { all = (ps && ps.listPlugins && ps.listPlugins()) || []; } catch (e) {}
    return all.find(function (p) { return p.id === pid; }) || { id: pid, name: pid, version: '', description: '' };
  }

  function pluginTools(pid) {
    var ps = window.PluginSystem;
    var tools = [];
    try { tools = (ps && ps.allTools && ps.allTools()) || []; } catch (e) {}
    return tools.filter(function (t) {
      return t._pluginId === pid || String(t.name || '').indexOf('plugin_' + pid + '_') === 0;
    });
  }

  function openToolbarPlugin(pid) {
    if (!pid) return;
    document.querySelectorAll('#plugin-detail-modal').forEach(function (n) { n.remove(); });
    var meta = pluginMeta(pid);
    var tools = pluginTools(pid);
    var toolsHtml = tools.length
      ? '<div style="max-height:300px;overflow-y:auto;border:1px solid var(--border-color,#444);border-radius:8px;">' +
        tools.map(function (t) {
          return '<div style="padding:7px 11px;border-bottom:1px solid var(--border-color,#333);font-size:11.5px;">' +
            '<code style="color:var(--text-primary,#ddd);">' + esc(String(t.name).replace('plugin_' + pid + '_', '')) + '</code>' +
            (t.description ? '<div style="color:var(--text-secondary,#999);margin-top:3px;font-size:10.5px;">' + esc(String(t.description).slice(0, 120)) + '</div>' : '') +
            '</div>';
        }).join('') + '</div>'
      : '<div style="font-size:11px;color:var(--text-secondary,#999);">该插件未注册工具。</div>';

    var wrap = document.createElement('div');
    wrap.id = 'plugin-detail-modal';
    wrap.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:10000;';
    wrap.innerHTML =
      '<div style="width:600px;max-width:92vw;max-height:84vh;overflow-y:auto;background:var(--bg-color,#1e1e1e);border:1px solid var(--border-color,#444);border-radius:12px;padding:18px 20px;box-shadow:0 12px 40px rgba(0,0,0,.4);">' +
        '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;">' +
          '<div><div style="font-size:14px;font-weight:600;color:var(--text-primary,#ddd);">' + esc(meta.name || pid) +
            (meta.version ? '<span style="font-size:11px;color:var(--text-tertiary,#888);font-weight:400;margin-left:8px;">v' + esc(meta.version) + '</span>' : '') + '</div>' +
            (meta.description ? '<div style="font-size:11px;color:var(--text-secondary,#999);margin-top:5px;line-height:1.6;">' + esc(meta.description) + '</div>' : '') + '</div>' +
          '<button data-fixclose="1" style="border:none;background:transparent;color:var(--text-secondary,#999);cursor:pointer;font-size:16px;flex-shrink:0;">✕</button>' +
        '</div>' +
        '<div style="font-size:12px;font-weight:600;color:var(--text-primary,#ddd);margin:14px 0 6px;">工具 ' + tools.length + '</div>' +
        toolsHtml +
      '</div>';
    document.body.appendChild(wrap);
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap || e.target.getAttribute('data-fixclose') === '1') wrap.remove();
    });
  }

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest && e.target.closest('.plugin-activity-btn');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    document.querySelectorAll('.activity-btn').forEach(function (i) { i.classList.remove('active'); });
    btn.classList.add('active');
    openToolbarPlugin(btn.getAttribute('data-plugin-id') || '');
  }, true);
})();
