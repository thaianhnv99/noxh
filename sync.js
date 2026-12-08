/* Cross-device sync for the NOXH pages.

   A page's state is kept as one JSON file in a private GitHub repo that the
   visitor names, read and written through the GitHub Contents API with a token
   that stays in this browser's localStorage. Nothing leaves the browser until
   the visitor connects a repo in the "Đồng bộ" dialog. */
(function(){
  "use strict";

  var API = 'https://api.github.com';
  var CFG_KEY = 'noxh-sync-config';
  var BASE_PREFIX = 'noxh-sync-base:';
  var REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  var POLL_MS = 10000;
  var PUSH_DELAY_MS = 800;

  var STATUS = {
    busy: 'Đang đồng bộ…',
    offline: 'Chờ mạng để đồng bộ',
    limit: 'GitHub đang giới hạn, sẽ thử lại',
    auth: 'Lỗi đồng bộ: token sai hoặc hết hạn',
    denied: 'Lỗi đồng bộ: token thiếu quyền ghi',
    notfound: 'Lỗi đồng bộ: không thấy repo',
    http: 'Lỗi đồng bộ, sẽ thử lại'
  };
  var HELP = {
    offline: 'Không kết nối được tới GitHub. Kiểm tra mạng rồi thử lại.',
    limit: 'GitHub đang giới hạn số lần gọi. Thử lại sau ít phút.',
    auth: 'GitHub từ chối token này: token sai hoặc đã hết hạn.',
    denied: 'Token chưa có quyền ghi vào repo. Cần quyền "Contents: Read and write".',
    notfound: 'Không thấy repo này, hoặc token chưa được cấp quyền với nó.',
    'public': 'Repo này đang công khai. Hãy dùng một repo riêng tư (private) để dữ liệu không lộ ra ngoài.',
    storage: 'Trình duyệt này không cho lưu thiết lập (có thể đang ở chế độ ẩn danh).',
    http: 'GitHub trả về lỗi. Thử lại sau.'
  };

  /* ---------- helpers ---------- */
  function has(o, k){ return Object.prototype.hasOwnProperty.call(o, k); }
  function isMap(x){ return !!x && typeof x === 'object' && !Array.isArray(x); }
  function canon(v){
    if(!isMap(v)) return JSON.stringify(v);
    return '{' + Object.keys(v).sort().map(function(k){ return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}';
  }
  function same(a, b){ return canon(a) === canon(b); }
  function hhmm(ms){ var d = new Date(ms); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }

  function lsGet(k){ try{ var raw = localStorage.getItem(k); return raw ? JSON.parse(raw) : null; }catch(e){ return null; } }
  function lsSet(k, v){ try{ localStorage.setItem(k, JSON.stringify(v)); return true; }catch(e){ return false; } }
  function lsDel(k){ try{ localStorage.removeItem(k); }catch(e){} }

  /* base64 of UTF-8 text, as the Contents API carries file bodies */
  function encode(str){
    var bytes = new TextEncoder().encode(str), bin = '';
    for(var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function decode(b64){
    var bin = atob(String(b64).replace(/\s+/g, '')), bytes = new Uint8Array(bin.length);
    for(var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function readConfig(){
    var c = lsGet(CFG_KEY);
    if(!c || typeof c.repo !== 'string' || typeof c.token !== 'string' || !REPO_RE.test(c.repo) || !c.token) return null;
    return { repo:c.repo, token:c.token };
  }
  function clearBases(){
    try{
      var drop = [];
      for(var i = 0; i < localStorage.length; i++){
        var k = localStorage.key(i);
        if(k && k.indexOf(BASE_PREFIX) === 0) drop.push(k);
      }
      drop.forEach(lsDel);
    }catch(e){}
  }

  /* ---------- merging ---------- */
  function val(m, k){ return has(m, k) ? m[k] : undefined; }
  function keysOf(maps){
    var seen = {}, out = [];
    maps.forEach(function(m){
      Object.keys(m).forEach(function(k){
        if(k !== '__proto__' && !has(seen, k)){ seen[k] = 1; out.push(k); }
      });
    });
    return out;
  }
  /* the synced part of a state object, as plain copies */
  function pick(src, S){
    var out = {};
    S.forEach(function(s){
      var m = src && src[s];
      out[s] = isMap(m) ? JSON.parse(JSON.stringify(m)) : {};
    });
    return out;
  }
  /* key by key: what this device changed since the last sync wins, everything else follows the repo */
  function merge3(local, base, remote, S){
    var out = {};
    S.forEach(function(s){
      var L = local[s], B = base[s], R = remote[s], M = out[s] = {};
      keysOf([L, B, R]).forEach(function(k){
        var v = same(val(L, k), val(B, k)) ? val(R, k) : val(L, k);
        if(v !== undefined) M[k] = v;
      });
    });
    return out;
  }
  /* first sync of a device: keep both sides, the repo wins where they disagree */
  function union(local, remote, S){
    var out = {};
    S.forEach(function(s){
      var L = local[s], R = remote[s], M = out[s] = {};
      keysOf([L, R]).forEach(function(k){ M[k] = has(R, k) ? R[k] : L[k]; });
    });
    return out;
  }

  /* ---------- GitHub ---------- */
  function Fail(kind, status, wait){ this.kind = kind; this.status = status || 0; this.wait = wait || 0; }
  function kindOf(err){ return (err instanceof Fail) ? err.kind : 'http'; }

  function call(cfg, method, path, body, etag){
    var headers = { 'Accept':'application/vnd.github+json', 'Authorization':'Bearer ' + cfg.token };
    if(body) headers['Content-Type'] = 'application/json';
    if(etag) headers['If-None-Match'] = etag;
    /* no-store: the API marks responses cacheable for 60 s, which would hide another device's edits */
    return fetch(API + '/repos/' + cfg.repo + path, {
      method: method, headers: headers, cache: 'no-store',
      body: body ? JSON.stringify(body) : undefined
    }).catch(function(){ throw new Fail('offline'); });
  }
  function classify(res){
    if(res.status === 401) return new Fail('auth', 401);
    if(res.status === 404) return new Fail('notfound', 404);
    if(res.status === 403 || res.status === 429){
      var wait = parseInt(res.headers.get('Retry-After'), 10) || 0;
      var limited = res.status === 429 || wait > 0 || res.headers.get('X-RateLimit-Remaining') === '0';
      return new Fail(limited ? 'limit' : 'denied', res.status, wait);
    }
    return new Fail('http', res.status);
  }

  function verify(cfg){
    return call(cfg, 'GET', '').then(function(res){
      if(!res.ok) throw classify(res);
      return res.json();
    }).then(function(info){
      if(!info || info['private'] !== true) throw new Fail('public');
    });
  }
  function getFile(cfg, file, etag){
    return call(cfg, 'GET', '/contents/' + file, null, etag).then(function(res){
      if(res.status === 304) return { same:true };
      if(res.status === 404) return { missing:true };   /* no file yet; a missing repo shows up when writing */
      if(!res.ok) throw classify(res);
      return res.json().then(function(j){
        var data = null;
        try{ data = JSON.parse(decode(j.content)); }catch(e){}
        /* an unreadable file is replaced; git history keeps the old one */
        if(!isMap(data)) return { missing:true, sha:j.sha };
        return { sha:j.sha, etag:res.headers.get('ETag'), data:data };
      });
    });
  }
  function putFile(cfg, file, doc, sha){
    var body = { message:'sync ' + file, content:encode(JSON.stringify(doc, null, 2) + '\n') };
    if(sha) body.sha = sha;
    return call(cfg, 'PUT', '/contents/' + file, body).then(function(res){
      if(res.status === 409 || res.status === 422) return { conflict:true };   /* the file moved on since it was read */
      if(!res.ok) throw classify(res);
      return res.json().then(function(j){ return { sha:j.content.sha }; });
    });
  }

  /* ---------- one page ---------- */
  function attach(opts){
    var S = opts.sections, file = opts.file, baseKey = BASE_PREFIX + file;
    var statusEl = opts.statusEl || null;
    var buttons = Array.prototype.slice.call(document.querySelectorAll('[data-act="sync"]'));

    /* base: the state this tab last reconciled with the repo. Held in memory so a tab
       that slept through another tab's edits is never mistaken for one that undid them. */
    var base = lsGet(baseKey);
    if(!base || !isMap(base.data)) base = null;

    var running = false, queued = false, halted = null, pauseUntil = 0, pushTimer = null, lastOk = 0, mode = 'off';
    var ui = null;

    function localNow(){ return pick(opts.getState(), S); }
    function stampNow(){ return +opts.getState().updatedAt || 0; }
    function dirty(){ return !base || !same(localNow(), pick(base.data, S)); }

    /* one read-merge-write pass; resolves true when data moved either way, null when sync is off */
    function round(tries){
      var cfg = readConfig();
      if(!cfg) return Promise.resolve(null);
      if(base && base.repo !== cfg.repo) base = null;
      var b = base, snap = localNow(), at = stampNow();
      return getFile(cfg, file, b && b.etag).then(function(r){
        var remote = null, sha = null, etag = null;
        if(r.same){ remote = pick(b.data, S); sha = b.sha; etag = b.etag; at = Math.max(at, +b.updatedAt || 0); }
        else if(r.missing){ sha = r.sha || null; }
        else { remote = pick(r.data, S); sha = r.sha; etag = r.etag || null; at = Math.max(at, +r.data.updatedAt || 0); }

        var merged = !remote ? snap : b ? merge3(snap, pick(b.data, S), remote, S) : union(snap, remote, S);
        var push = !remote || !same(merged, remote);
        var doc = { v:1, updatedAt: at || Date.now() };
        S.forEach(function(s){ doc[s] = merged[s]; });

        return (push ? putFile(cfg, file, doc, sha) : Promise.resolve({ sha:sha })).then(function(w){
          if(w.conflict){
            if(tries >= 3) throw new Fail('http', 409);
            if(b) b.etag = null;
            return round(tries + 1);
          }
          base = { repo:cfg.repo, sha:w.sha, etag: push ? null : etag, updatedAt:doc.updatedAt, data:merged };
          lsSet(baseKey, base);

          /* edits made while the request was in flight stay; they go out in the next pass */
          var now = localNow(), next = merge3(now, snap, merged, S), pulled = !same(next, now);
          if(pulled){
            var out = { updatedAt: Math.max(stampNow(), doc.updatedAt) };
            S.forEach(function(s){ out[s] = next[s]; });
            opts.applyState(out);
          }
          if(!same(next, merged)) queued = true;
          return push || pulled;
        });
      });
    }

    function kick(){
      clearTimeout(pushTimer); pushTimer = null;
      if(!readConfig()){ if(mode !== 'off') show('off'); return; }
      if(halted || Date.now() < pauseUntil) return;
      if(running){ queued = true; return; }
      running = true;
      if(mode !== 'ok' || dirty()) show('busy');   /* a background check with nothing to send stays quiet */
      round(0).then(function(moved){
        if(moved === null){ show('off'); return; }
        if(moved || mode !== 'ok'){ lastOk = Date.now(); show('ok'); }
      }, function(err){
        var kind = kindOf(err);
        if(!(err instanceof Fail) && window.console) console.error(err);
        if(kind === 'auth' || kind === 'denied' || kind === 'notfound') halted = kind;
        if(kind === 'limit') pauseUntil = Date.now() + (err.wait || 60) * 1000;
        show(kind);
      }).then(function(){
        running = false;
        if(queued){ queued = false; kick(); }
      });
    }

    function show(m){
      var prev = mode;
      mode = m;
      /* 'off' rewrites the status only when sync was just switched off, so the page's own text stays */
      var text = m === 'ok' ? 'Đã đồng bộ ' + hhmm(lastOk) : m === 'off' ? (prev !== 'off' ? opts.idleText : '') : STATUS[m];
      if(statusEl && text && statusEl.textContent !== text) statusEl.textContent = text;
      var mark = (m === 'ok' || m === 'busy' || m === 'off') ? m : 'error';
      buttons.forEach(function(b){ b.setAttribute('data-sync', mark); });
      if(ui && ui.el.open) describe();
    }

    /* the page calls this after every local save */
    function changed(){
      if(!readConfig()) return;
      if(halted){ show(halted); return; }
      clearTimeout(pushTimer);
      pushTimer = setTimeout(kick, PUSH_DELAY_MS);
    }

    function use(cfg){
      var old = readConfig();
      if(!lsSet(CFG_KEY, cfg)) throw new Fail('storage');
      if(!old || old.repo !== cfg.repo){ clearBases(); base = null; }
      halted = null; pauseUntil = 0;
      kick();
    }

    /* ---------- dialog ---------- */
    function build(){
      var el = document.createElement('dialog');
      el.className = 'nsync';
      el.innerHTML =
        '<form novalidate>' +
          '<h3>Đồng bộ giữa các thiết bị</h3>' +
          '<p>Tick, ghi chú và số đã nhập sẽ được lưu vào một repo riêng tư trên GitHub của bạn, để máy nào mở trang cũng thấy giống nhau. Token chỉ nằm trong trình duyệt này.</p>' +
          '<label>Repo dữ liệu (riêng tư)<input name="repo" type="text" placeholder="tên-tài-khoản/tên-repo" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>' +
          '<label>Token GitHub<input name="token" type="password" placeholder="github_pat_…" autocomplete="off" autocapitalize="off" spellcheck="false">' +
            '<small>Loại fine-grained, chỉ cấp cho repo này, quyền "Contents: Read and write".</small></label>' +
          '<label data-k="linkrow" hidden>Link cho máy khác<input name="link" type="text" readonly></label>' +
          '<p class="nsync-msg" role="status"></p>' +
          '<div class="nsync-btns">' +
            '<button type="submit" class="primary">Kết nối</button>' +
            '<button type="button" data-k="link">Sao chép link cho máy khác</button>' +
            '<button type="button" data-k="off">Ngắt đồng bộ</button>' +
            '<button type="button" data-k="close">Đóng</button>' +
          '</div>' +
        '</form>';
      document.body.appendChild(el);
      var q = function(sel){ return el.querySelector(sel); };
      var u = {
        el: el, form: q('form'), repo: q('[name=repo]'), token: q('[name=token]'),
        linkRow: q('[data-k=linkrow]'), link: q('[name=link]'), msg: q('.nsync-msg'),
        go: q('.primary'), linkBtn: q('[data-k=link]'), offBtn: q('[data-k=off]'), sticky: false
      };
      u.form.addEventListener('submit', function(e){ e.preventDefault(); connect(); });
      u.linkBtn.addEventListener('click', copyLink);
      u.offBtn.addEventListener('click', disconnect);
      q('[data-k=close]').addEventListener('click', function(){ el.close(); });
      return u;
    }

    function say(text, bad, sticky){
      ui.msg.textContent = text || '';
      ui.msg.classList.toggle('bad', !!bad);
      ui.sticky = !!sticky;
    }
    /* the dialog's message line follows the sync state, unless it is showing the answer to a button */
    function describe(){
      var cfg = readConfig(), problem = halted || ((mode !== 'ok' && mode !== 'busy' && mode !== 'off') ? mode : null);
      ui.linkBtn.hidden = ui.offBtn.hidden = !cfg;
      if(ui.sticky && !problem) return;
      if(!cfg) say('');
      else if(problem) say(HELP[problem] || HELP.http, true);
      else if(mode === 'ok') say('Đang đồng bộ với ' + cfg.repo + '. Lần gần nhất: ' + hhmm(lastOk) + '.');
      else say(STATUS.busy);
    }
    function open(prefill, message){
      if(!ui) ui = build();
      var cfg = prefill || readConfig();
      ui.repo.value = cfg ? cfg.repo : guessRepo();
      ui.token.value = cfg ? cfg.token : '';
      ui.linkRow.hidden = true; ui.link.value = '';
      ui.sticky = false;
      describe();
      if(message) say(message, true, true);
      if(!ui.el.open){ if(ui.el.showModal) ui.el.showModal(); else ui.el.setAttribute('open', ''); }
    }
    function guessRepo(){
      var m = /^([A-Za-z0-9-]+)\.github\.io$/.exec(location.hostname);
      return m ? m[1] + '/noxh-data' : '';
    }

    function connect(){
      var repo = ui.repo.value.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
      var token = ui.token.value.trim();
      if(!REPO_RE.test(repo)){ say('Nhập repo theo dạng tên-tài-khoản/tên-repo.', true, true); ui.repo.focus(); return; }
      if(!token){ say('Dán token vào ô Token.', true, true); ui.token.focus(); return; }
      var cfg = { repo:repo, token:token };
      ui.go.disabled = true;
      say('Đang kiểm tra…', false, true);
      verify(cfg).then(function(){
        use(cfg);
        ui.repo.value = repo;
        ui.sticky = false;
        describe();
      }).catch(function(err){
        say(HELP[kindOf(err)] || HELP.http, true, true);
      }).then(function(){ ui.go.disabled = false; });
    }

    function copyLink(){
      var cfg = readConfig();
      if(!cfg) return;
      var code = encode(JSON.stringify({ r:cfg.repo, t:cfg.token })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      var url = location.href.split('#')[0] + '#sync=' + code;
      var warn = ' Link có chứa token: chỉ gửi cho chính bạn, mở trên máy kia một lần là xong.';
      function manual(){
        ui.linkRow.hidden = false; ui.link.value = url; ui.link.focus(); ui.link.select();
        say('Sao chép link trong ô trên.' + warn, false, true);
      }
      if(navigator.clipboard && navigator.clipboard.writeText){
        navigator.clipboard.writeText(url).then(function(){ say('Đã sao chép link.' + warn, false, true); }, manual);
      } else manual();
    }

    function disconnect(){
      if(!window.confirm('Ngắt đồng bộ trên thiết bị này? Dữ liệu vẫn còn trong trình duyệt và trong repo.')) return;
      lsDel(CFG_KEY); clearBases(); base = null; halted = null; pauseUntil = 0;
      show('off');
      ui.token.value = '';
      say('Đã ngắt đồng bộ trên thiết bị này.', false, true);
    }

    /* a setup link made by "Sao chép link cho máy khác": #sync=<repo and token> */
    function takeLink(){
      var m = /^#sync=([A-Za-z0-9_-]+)$/.exec(location.hash);
      if(!m) return false;
      try{ history.replaceState(null, '', location.pathname + location.search); }catch(e){}
      var c = null;
      try{ c = JSON.parse(decode(m[1].replace(/-/g, '+').replace(/_/g, '/'))); }catch(e){}
      if(!c || typeof c.r !== 'string' || typeof c.t !== 'string' || !REPO_RE.test(c.r) || !c.t) return false;
      /* asked every time: a link from someone else would send this device's data to their repo */
      if(!window.confirm('Bật đồng bộ với repo ' + c.r + ' trên thiết bị này?\n\nChỉ đồng ý nếu link này do chính bạn tạo.')) return false;
      var cfg = { repo:c.r, token:c.t };
      verify(cfg).then(function(){ use(cfg); }).catch(function(err){ open(cfg, HELP[kindOf(err)] || HELP.http); });
      return true;
    }

    /* ---------- wiring ---------- */
    buttons.forEach(function(b){ b.addEventListener('click', function(){ open(); }); });
    document.addEventListener('visibilitychange', function(){
      if(document.visibilityState === 'visible') kick();
      else if(pushTimer) kick();   /* leaving the page: send a pending edit now */
    });
    window.addEventListener('online', kick);
    window.addEventListener('hashchange', takeLink);   /* setup link opened in a tab that already shows the page */
    window.addEventListener('pageshow', function(e){ if(e.persisted) kick(); });
    window.addEventListener('storage', function(e){
      if(e.key !== CFG_KEY) return;   /* sync was set up or switched off in another tab */
      halted = null; pauseUntil = 0;
      kick();
    });
    setInterval(function(){ if(document.visibilityState === 'visible') kick(); }, POLL_MS);

    show('off');
    if(!takeLink()) setTimeout(kick, 0);

    return { changed: changed, on: function(){ return !!readConfig(); } };
  }

  var style = document.createElement('style');
  style.textContent =
    '[data-act="sync"]::before{content:"";display:inline-block;width:7px;height:7px;margin-right:7px;border-radius:50%;background:var(--line);vertical-align:1px}' +
    '[data-act="sync"][data-sync="ok"]::before{background:var(--official)}' +
    '[data-act="sync"][data-sync="busy"]::before{background:var(--muted)}' +
    '[data-act="sync"][data-sync="error"]::before{background:var(--seal)}' +
    '.nsync{box-sizing:border-box;width:min(440px,calc(100vw - 32px));max-height:calc(100vh - 32px);max-height:calc(100dvh - 32px);overflow:auto;padding:22px;border:1px solid var(--line);border-radius:12px;background:var(--surface);color:var(--ink);font-family:var(--body);font-size:15px;line-height:1.55}' +
    '.nsync::backdrop{background:rgba(10,20,24,.5)}' +
    '.nsync h3{font-family:var(--display);font-size:19px;margin:0 0 8px}' +
    '.nsync p{margin:0 0 14px;color:var(--ink-2)}' +
    '.nsync label{display:block;margin-bottom:12px;font-family:var(--display);font-weight:600;font-size:13px}' +
    '.nsync input{display:block;box-sizing:border-box;width:100%;margin-top:5px;padding:10px 11px;border:1px solid var(--line);border-radius:7px;background:var(--paper);color:var(--ink);font-family:var(--mono);font-size:16px}' +
    '.nsync small{display:block;margin-top:5px;font-family:var(--body);font-weight:400;font-size:12.5px;color:var(--muted)}' +
    '.nsync .nsync-msg{min-height:1.55em;font-size:14px}' +
    '.nsync .nsync-msg.bad{color:var(--seal)}' +
    '.nsync-btns{display:flex;flex-wrap:wrap;gap:8px}' +
    '.nsync .primary,.nsync .primary:hover{background:var(--official);border-color:var(--official);color:var(--surface)}' +
    '.nsync .primary:disabled{opacity:.6;cursor:default}' +
    '.nsync [hidden]{display:none}';
  document.head.appendChild(style);

  window.NoxhSync = { attach: attach };
})();
