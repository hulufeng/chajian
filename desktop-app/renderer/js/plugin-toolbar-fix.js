/* 2026-11-24 插件工具链活动栏按钮修复
 * 问题：app.js 里 .plugin-activity-btn 的处理逻辑嵌在某个初始化分支内，
 *       实测点击 9 个工具链按钮（Arduino/ESP-IDF 等）完全无反应（无异常、无弹窗、active 不变）。
 * 方案：本文件独立全局作用域实现——捕获阶段拦截点击，打开自包含的插件详情弹窗，
 *       不依赖 app.js 内任何局部函数。
 * 2026-11-30 补：工具「运行」按钮 + 参数表单 + 执行结果（对齐 app.js showPluginDetail 的 command:invoke）。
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

  function pluginActive(pid) {
    var ps = window.PluginSystem;
    var reg = [];
    try { reg = (ps && ps.listPlugins && ps.listPlugins()) || []; } catch (e) {}
    var p = reg.find(function (x) { return x.id === pid; });
    return p ? p.active !== false : true;
  }

  function openToolbarPlugin(pid) {
    if (!pid) return;
    document.querySelectorAll('#plugin-detail-modal').forEach(function (n) { n.remove(); });
    var meta = pluginMeta(pid);
    var tools = pluginTools(pid);
    var active = pluginActive(pid);

    function shortName(t) { return String(t.name || '').replace('plugin_' + pid + '_', ''); }

    function formHtml(t, ti) {
      var schema = t.parameters || { type: 'object', properties: {} };
      var props = schema.properties || {};
      var required = Array.isArray(schema.required) ? schema.required : [];
      var keys = Object.keys(props);
      if (!keys.length) return '<div style="font-size:10.5px;color:var(--text-tertiary,#888);">该工具无需参数</div>';
      return keys.map(function (k) {
        var p = props[k] || {};
        var label = esc(String(p.description || k)) + (required.indexOf(k) >= 0 ? ' <span style="color:var(--error,#ef4444);">*</span>' : '');
        var ph = esc(String(p.default !== undefined ? p.default : (p.type === 'number' ? '0' : '')));
        var inp = p.type === 'boolean'
          ? '<input type="checkbox" data-tkey="' + esc(k) + '" data-ttype="boolean" style="width:auto;">'
          : '<input type="' + (p.type === 'number' ? 'number' : 'text') + '" data-tkey="' + esc(k) + '" data-ttype="' + (p.type === 'number' ? 'number' : 'string') + '" placeholder="' + ph + '" style="flex:1;min-width:0;background:var(--bg-color,#252526);border:1px solid var(--border-color,#444);color:var(--text-primary,#ddd);padding:4px 7px;border-radius:5px;font-size:11px;">';
        return '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;"><span style="font-size:10.5px;color:var(--text-secondary,#999);min-width:96px;">' + label + '</span>' + inp + '</div>';
      }).join('');
    }

    var toolsHtml = tools.length
      ? '<div style="max-height:300px;overflow-y:auto;border:1px solid var(--border-color,#444);border-radius:8px;">' +
        tools.map(function (t, ti) {
          return '<div style="border-bottom:1px solid var(--border-color,#333);">' +
            '<div style="display:flex;align-items:center;gap:8px;padding:7px 11px;">' +
              '<code style="color:var(--text-primary,#ddd);font-size:11.5px;flex:1;">' + esc(shortName(t)) + '</code>' +
              '<button data-fixrun="' + ti + '" class="fix-run" style="padding:2px 8px;font-size:10px;cursor:pointer;border:1px solid var(--border-color,#555);background:var(--surface-2,#2a2a2a);color:var(--text-primary,#ddd);border-radius:5px;flex-shrink:0;">运行</button>' +
            '</div>' +
            (t.description ? '<div style="padding:0 11px 6px;color:var(--text-secondary,#999);font-size:10.5px;">' + esc(String(t.description).slice(0, 120)) + '</div>' : '') +
            '<div data-fixform="' + ti + '" style="display:none;padding:9px 11px;background:var(--surface-2,#252526);border-top:1px solid var(--border-color,#333);">' +
              formHtml(t, ti) +
              '<div style="display:flex;gap:6px;margin-top:8px;">' +
                '<button data-fixexec="' + ti + '" class="fix-exec" style="padding:3px 10px;font-size:10.5px;cursor:pointer;background:var(--primary,#2563eb);color:#fff;border:none;border-radius:5px;">执行</button>' +
                '<button data-fixcancel="' + ti + '" class="fix-cancel" style="padding:3px 10px;font-size:10.5px;cursor:pointer;border:1px solid var(--border-color,#555);background:transparent;color:var(--text-secondary,#999);border-radius:5px;">取消</button>' +
              '</div>' +
            '</div>' +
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
        '<div style="font-size:11px;color:var(--text-secondary,#999);margin:10px 0;">状态：' + (active ? '✅ 已启用（工具已注入 AI）' : '⏸ 已禁用') + '</div>' +
        '<div style="font-size:12px;font-weight:600;color:var(--text-primary,#ddd);margin:14px 0 6px;">工具 ' + tools.length + ' <span style="font-weight:400;color:var(--text-tertiary,#888);font-size:10.5px;">· 点「运行」直接使用</span></div>' +
        toolsHtml +
        '<div data-fixresult style="display:none;margin-top:10px;border-top:1px solid var(--border-color,#444);padding-top:10px;">' +
          '<div style="font-size:11.5px;font-weight:600;color:var(--text-primary,#ddd);margin-bottom:6px;">执行结果 <span data-fixresult-name style="font-weight:400;color:var(--text-tertiary,#888);"></span></div>' +
          '<pre data-fixresult-body style="max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:10.5px;line-height:1.6;font-family:Consolas,monospace;background:var(--surface-2,#252526);border:1px solid var(--border-color,#444);border-radius:6px;padding:9px;margin:0;color:var(--text-primary,#ddd);"></pre>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);

    function showResult(name, text, ok) {
      var box = wrap.querySelector('[data-fixresult]');
      var nm = wrap.querySelector('[data-fixresult-name]');
      var bd = wrap.querySelector('[data-fixresult-body]');
      if (!box || !bd) return;
      box.style.display = '';
      if (nm) nm.textContent = '· ' + name + (ok ? '' : '（失败）');
      bd.textContent = String(text == null ? '(无返回)' : (typeof text === 'object' ? JSON.stringify(text, null, 2) : text)).slice(0, 6000);
      bd.style.color = ok ? 'var(--text-primary,#ddd)' : 'var(--error,#ef4444)';
    }

    wrap.addEventListener('click', async function (e) {
      var t = e.target;
      if (t === wrap || t.getAttribute('data-fixclose') === '1') { wrap.remove(); return; }

      var run = t.closest && t.closest('[data-fixrun]');
      if (run) {
        var ti = run.getAttribute('data-fixrun');
        wrap.querySelectorAll('[data-fixform]').forEach(function (f) { f.style.display = 'none'; });
        var form = wrap.querySelector('[data-fixform="' + ti + '"]');
        if (form) form.style.display = '';
        return;
      }

      var cancel = t.closest && t.closest('[data-fixcancel]');
      if (cancel) {
        var cf = wrap.querySelector('[data-fixform="' + cancel.getAttribute('data-fixcancel') + '"]');
        if (cf) cf.style.display = 'none';
        return;
      }

      var exec = t.closest && t.closest('[data-fixexec]');
      if (exec) {
        var idx = Number(exec.getAttribute('data-fixexec'));
        var def = tools[idx];
        if (!def) return;
        var nm = shortName(def);
        if (!active) { showResult(nm, '该插件已禁用，请在插件管理中启用后再运行。', false); return; }

        var args = {};
        var ef = wrap.querySelector('[data-fixform="' + idx + '"]');
        if (ef) ef.querySelectorAll('[data-tkey]').forEach(function (inp) {
          var k = inp.getAttribute('data-tkey'), ty = inp.getAttribute('data-ttype');
          var v = ty === 'boolean' ? inp.checked : (ty === 'number' ? (inp.value === '' ? '' : Number(inp.value)) : inp.value);
          if (v === '' || v === undefined) return;
          args[k] = v;
        });
        var schema = def.parameters || {};
        var req = Array.isArray(schema.required) ? schema.required : [];
        var miss = req.filter(function (k) { return !(k in args) || args[k] === ''; });
        if (miss.length) { showResult(nm, '缺少必填参数：' + miss.join('、'), false); return; }

        var old = exec.textContent;
        exec.disabled = true; exec.textContent = '执行中…';
        try {
          var ps = window.PluginSystem;
          var target = (ps && ps.getToolDef && ps.getToolDef(def.name)) || def;
          var res = await target.execute(args);
          var s = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
          var failed = /^\s*Error[:( ]|错误[:：]|ENOENT|不是可执行文件/.test(String(s));
          showResult(nm, s, !failed);
        } catch (err) {
          showResult(nm, '执行异常：' + (err && err.message ? err.message : String(err)), false);
        } finally { exec.disabled = false; exec.textContent = old; }
      }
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
