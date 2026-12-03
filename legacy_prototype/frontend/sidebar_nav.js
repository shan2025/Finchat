// sidebar_nav.js — shared sidebar for every FinChat page (dark warm rail:
// brand, New chat, Recent, Navigation, System, profile card). Every page,
// Chat included, includes this file and gets its #sideNav rebuilt in place.
// Shared-JS pattern: survives design-tool regens —
// if a regen wipes the include, re-add <script src="sidebar_nav.js"></script>.
//
// Page hooks (optional), read at build time from window.fcRail:
//   newChat()       — the New chat button calls this instead of navigating.
//   renderRecents() — the page paints #sbnRecent itself (Chat does, so a
//                     conversation opens in place and rows carry its extra
//                     actions); the rail then skips its own fetch.
// file:// fallback — route root-relative "/api/…" fetches to the local backend
// when a page is opened directly from disk. Global + idempotent; no-op over http.
(function(){ if(location.protocol==='file:'&&!window.__apiFileFix){ window.__apiFileFix=true; var _f=window.fetch.bind(window);
  window.fetch=function(u,o){ try{ if(typeof u==='string'&&u.charAt(0)==='/') u='http://localhost:3000'+u; }catch(e){} return _f(u,o); }; } })();
(function () {
  var API = (typeof window.API_URL === 'string' && window.API_URL)
    ? window.API_URL
    : (location.protocol.indexOf('http') === 0 ? location.origin : 'http://localhost:3000');

  function getSession() {
    try {
      var raw = sessionStorage.getItem('finchat_user') || localStorage.getItem('finchat_session');
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  // The token is stored beside the user, not always inside it: only the
  // localStorage 'finchat_session' copy carries a `token` field, so a tab whose
  // session came from sessionStorage has none — and everything here that was
  // gated on `sess.token` silently did nothing in that tab.
  function getToken(sess) {
    try {
      return localStorage.getItem('finchat_token') || sessionStorage.getItem('finchat_token') ||
        (sess && sess.token) || '';
    } catch (e) { return (sess && sess.token) || ''; }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var PAGE_KEYS = [
    ['finchat_dashboard', 'operations'],
    ['finchat_agents', 'agents'],
    ['finchat_chat', 'chat'],
    ['finchat_groupchat', 'groupchat'],
    ['finchat_neuralspace', 'neuralspace'],
    ['finchat_universe', 'neuralspace'], // old name — the page now redirects
    ['finchat_neuralmap', 'neuralmap'],
    ['finchat_neuralnetwork', 'neuralmap'], // Model Lab lives under Neural Map
    ['finchat_agentmap', 'brainmodel'],
    ['finchat_brainmodel', 'brainmodel'], // old name — the page now redirects
    // Planning is one rail item over three pages: the chooser, mind maps, boards.
    ['finchat_planning', 'mindmap'],
    ['finchat_mindmap', 'mindmap'],
    ['finchat_board', 'mindmap'],
    ['finchat_knowledge', 'knowledge'],
    ['finchat_reports', 'reports'],
    // Blockchain + Audit Logs were pulled out of the top-level rail and now live
    // under Settings → Security & audit; map their pages to the Settings key so
    // that row highlights while you're on them.
    ['finchat_blockchain', 'settings'],
    ['finchat_audit', 'settings'],
    ['finchat_settings', 'settings'],
    ['finchat_inbox', 'chat']
  ];
  function activeKey() {
    var p = location.pathname.toLowerCase();
    for (var i = 0; i < PAGE_KEYS.length; i++) {
      if (p.indexOf(PAGE_KEYS[i][0]) >= 0) return PAGE_KEYS[i][1];
    }
    return '';
  }

  var AGENT_AVATARS = {
    plato: 'plato_avatar.png', aurelius: 'aurelius_avatar.png',
    atlas: 'atlas_avatar.png', rasha: 'rasha_avatar.png', nova: 'nova_avatar.png',
    hopper: 'hopper_avatar.png', feynman: 'feynman_avatar.png'
  };
  // Agents with no PNG of their own. Without an entry here they fall through to
  // the generic 🤖 bubble, which reads as "unknown sender" rather than as a
  // named agent — so they get a coloured initial plate instead.
  // The server's personaAvatar for these is SVG markup, which the fallback below
  // escapes and prints as text — that is how "<rect rx=..." ended up spilling
  // across the Recent list.
  var AGENT_PLATES = {};
  function agentBubble(id) {
    var base = 'width:24px; height:24px; border-radius:999px; flex-shrink:0; display:inline-flex; align-items:center; justify-content:center;';
    if (AGENT_AVATARS[id]) {
      return '<span style="' + base + ' overflow:hidden; background:#efe8de;"><img src="' + AGENT_AVATARS[id] + '" style="width:100%;height:100%;object-fit:cover;"></span>';
    }
    var p = AGENT_PLATES[id];
    if (p) {
      return '<span style="' + base + ' background:' + p.bg + '; color:' + p.fg + '; font-size:12px; font-weight:700;">' + p.initial + '</span>';
    }
    return null;
  }

  // The mascot head, at finchat_login.html's original coordinates — the viewBox
  // is just cropped to its bounding box. Inlined rather than <img src> because
  // the mark has to invert with the rail theme: ink follows currentColor
  // (--sbn-fg) and the face panel is punched in --sbn-bg, so it reads cream-on-
  // espresso and brown-on-cream without a second file.
  var MASCOT_HEAD =
    // Tilted -7deg about the head's bbox centre (55,40) to match the lean the
    // login robot has mid-animation. The viewBox is widened from "17 7 76 66"
    // to the rotated bounding box so the antenna and nubs don't clip.
    '<svg viewBox="13.25 2.6 83.5 74.8" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
    '<g transform="rotate(-7 55 40)">' +
      '<circle cx="55" cy="12" r="5" fill="currentColor"/>' +
      '<rect x="53.5" y="14" width="3" height="15" rx="1.5" fill="currentColor"/>' +
      '<path d="M 23 48 Q 17 48 17 41 Q 17 34 23 34 Z" fill="currentColor"/>' +
      '<path d="M 87 48 Q 93 48 93 41 Q 93 34 87 34 Z" fill="currentColor"/>' +
      '<rect x="25" y="27" width="60" height="46" rx="22" fill="currentColor"/>' +
      // Fallback matters: an undefined var here makes fill invalid, which paints
      // the face solid black and erases the eyes.
      '<rect x="35" y="37" width="40" height="26" rx="12" fill="var(--sbn-bg, #2a241d)"/>' +
      '<circle cx="46" cy="48" r="4.5" fill="currentColor"/>' +
      '<circle cx="64" cy="48" r="4.5" fill="currentColor"/>' +
    '</g>' +
    '</svg>';

  var CSS = [
    // Espresso (default, dark) theme vars — the cream theme overrides them below.
    '#sideNav.sbn { --sbn-bg:#2a241d; --sbn-fg:#efe6d6; --sbn-muted:#a99e88; --sbn-accent:#c67139; --sbn-accent-hover:#b2622d; --sbn-item:#cfc3ad; --sbn-hover:rgba(255,255,255,.07); --sbn-soon:#867a63; --sbn-badge:rgba(239,230,214,.1); --sbn-line:rgba(239,230,214,.14); }',
    // Cream (light) theme — from the app design system\'s cream family.
    '#sideNav.sbn.sbn-cream { --sbn-bg:#f3eee3; --sbn-fg:#3a2e23; --sbn-muted:#8c7a6b; --sbn-accent:#c67139; --sbn-accent-hover:#b2622d; --sbn-item:#5c4a38; --sbn-hover:rgba(58,46,35,.07); --sbn-soon:#b3a693; --sbn-badge:rgba(58,46,35,.08); --sbn-line:rgba(58,46,35,.12); border-right:1px solid #d6ccbc; }',
    '#sideNav.sbn { background:var(--sbn-bg) !important; color:var(--sbn-fg) !important; overflow-x:hidden; overflow-y:auto; padding:0 !important; display:flex; flex-direction:column; }',
    // Geometry belongs to the rail, not to each page's markup. Every page
    // declared the same `fixed left-0 top-0 w-64` utilities, so this changes
    // nothing for them — but the element is persistent under spa_router.js,
    // and a page that styled it differently (Mind Maps) used to leave the rail
    // static and full-width on whatever page you navigated to next.
    '#sideNav.sbn { position:fixed; left:0; top:0; height:100%; width:256px; z-index:40; }',
    // Only the nav list gives up space when the viewport is short; everything
    // else keeps its natural height so nothing collapses into anything else.
    '#sideNav.sbn > * { flex:0 0 auto; }',
    '#sideNav.sbn .sbn-scroll { flex:1 1 0%; min-height:132px; overflow-y:auto; padding:8px 14px; }',
    '.sbn-head { padding:22px 22px 14px; display:flex; align-items:flex-start; gap:8px; }',
    '.sbn-logo { flex:0 0 auto; line-height:0; cursor:pointer; margin-top:1px; color:var(--sbn-fg); }',
    // Wider than the upright mark was (34px): the tilted viewBox carries
    // rotation slack, so the head reads the same optical size at 37px.
    '.sbn-logo svg { display:block; width:37px; height:auto; }',
    '.sbn-brand { font-size:27px; line-height:1; letter-spacing:-.01em; color:var(--sbn-fg); }',
    '.sbn-brandsub { font-size:10.5px; letter-spacing:.22em; text-transform:uppercase; color:var(--sbn-muted); margin-top:7px; }',
    '.sbn-newwrap { padding:4px 14px 12px; }',
    '.sbn-recentwrap { padding:0 14px 12px; }',
    '.sbn-recentlist { display:flex; flex-direction:column; gap:2px; max-height:150px; overflow-y:auto; }',
    '.sbn-foot { padding:12px 14px 16px; border-top:1px solid var(--sbn-line); }',
    '.sbn-avatar { width:38px; height:38px; border-radius:999px; overflow:hidden; display:flex; align-items:center; justify-content:center; flex-shrink:0; background:linear-gradient(135deg,#d67f48,#8c491a); color:#fff; font-size:15px; }',
    '.sbn-uname { font-size:14px; font-weight:700; color:var(--sbn-fg); }',
    '.sbn-urole { font-size:11px; color:var(--sbn-muted); margin-top:1px; }',
    '.sbn-label { font-size:10.5px; letter-spacing:.16em; text-transform:uppercase; color:var(--sbn-muted); padding:8px 12px 6px; font-weight:700; }',
    '.sbn-syslabel { padding-top:20px; }',
    '.sbn-item { display:flex; align-items:center; gap:12px; padding:10px 12px; border-radius:12px; color:var(--sbn-item); font-size:14px; font-weight:600; text-decoration:none; cursor:pointer; transition:background .14s ease, color .14s ease; }',
    '.sbn-item:hover { background:var(--sbn-hover); }',
    '.sbn-item.sbn-active { background:var(--sbn-accent); color:#fff; font-weight:700; box-shadow:0 6px 16px rgba(140,73,26,.32); }',
    '.sbn-item.sbn-soon { color:var(--sbn-soon); cursor:default; }',
    '.sbn-item.sbn-soon:hover { background:transparent; }',
    '.sbn-soonbadge { margin-left:auto; font-size:9px; letter-spacing:.1em; padding:3px 7px; border-radius:999px; background:var(--sbn-badge); color:var(--sbn-muted); }',
    '.sbn-recent { display:flex; align-items:center; gap:10px; padding:8px 12px; border-radius:12px; color:var(--sbn-item); font-size:13px; font-weight:500; text-decoration:none; cursor:pointer; transition:background .14s ease; }',
    '.sbn-recent:hover { background:var(--sbn-hover); }',
    // The conversation open right now (only Chat marks one).
    '.sbn-recent.sbn-rcur { color:var(--sbn-fg); background:var(--sbn-hover); font-weight:600; }',
    '.sbn-ract { display:none; align-items:center; gap:2px; flex-shrink:0; margin-left:auto; }',
    '.sbn-ract button, .sbn-rmore { display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; border:none; border-radius:6px; background:transparent; color:var(--sbn-muted); cursor:pointer; padding:0; }',
    '.sbn-ract button:hover { background:var(--sbn-hover); color:var(--sbn-fg); }',
    // Copy / rename / delete appear on hover, which a touch screen never has —
    // and tapping the row itself opens the chat. So a touch device gets a "⋯"
    // button that swaps in the actions for that one row instead. Scoped to
    // (hover:hover) so a tap's sticky :hover cannot open them as well.
    '.sbn-rmore { display:none; flex-shrink:0; margin-left:auto; }',
    '@media (hover:hover) { .sbn-recent:hover .sbn-ract { display:inline-flex; } }',
    '@media (hover:none) {',
    '  .sbn-rmore { display:inline-flex; width:34px; height:34px; margin-right:-6px; }',
    '  .sbn-recent.sbn-ract-open .sbn-rmore { display:none; }',
    '  .sbn-recent.sbn-ract-open .sbn-ract { display:inline-flex; }',
    '  .sbn-ract button { width:34px; height:34px; }',
    '}',
    '.sbn-newchat { width:100%; display:inline-flex; align-items:center; justify-content:center; gap:8px; padding:11px; border-radius:999px; border:none; background:var(--sbn-accent); color:#fff; font-family:inherit; font-weight:700; font-size:13.5px; cursor:pointer; }',
    '.sbn-newchat:hover { background:var(--sbn-accent-hover); }',
    '.sbn-themebtn { display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; border:none; border-radius:999px; background:var(--sbn-badge); color:var(--sbn-muted); cursor:pointer; padding:0; }',
    '.sbn-themebtn:hover { color:var(--sbn-fg); }',
    '@media (pointer:coarse) { .sbn-themebtn { width:40px; height:40px; } }',
    '.sbn-close { display:none; align-items:center; justify-content:center; width:40px; height:40px; border:none; border-radius:999px; background:var(--sbn-badge); color:var(--sbn-fg); cursor:pointer; padding:0; flex-shrink:0; }',
    '@media (max-width:1023px) { .sbn-close { display:inline-flex; } }',
    '.sbn-truncate { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; }',
    // Scrollbars in the rail: the gutter is always reserved (so nothing shifts)
    // but the thumb only paints while the pointer/focus is in the rail, keeping
    // the chat page\'s clean look without hiding the fact that a region scrolls.
    '#sideNav.sbn, #sideNav.sbn [data-sbn-scroll] { scrollbar-width:thin; scrollbar-color:transparent transparent; }',
    '#sideNav.sbn:hover, #sideNav.sbn:focus-within, #sideNav.sbn:hover [data-sbn-scroll], #sideNav.sbn:focus-within [data-sbn-scroll] { scrollbar-color:var(--sbn-line) transparent; }',
    '#sideNav.sbn::-webkit-scrollbar, #sideNav.sbn [data-sbn-scroll]::-webkit-scrollbar { width:8px; height:0; }',
    '#sideNav.sbn::-webkit-scrollbar-track, #sideNav.sbn [data-sbn-scroll]::-webkit-scrollbar-track { background:transparent; }',
    '#sideNav.sbn::-webkit-scrollbar-thumb, #sideNav.sbn [data-sbn-scroll]::-webkit-scrollbar-thumb { background:transparent; border-radius:999px; }',
    '#sideNav.sbn:hover::-webkit-scrollbar-thumb, #sideNav.sbn:focus-within::-webkit-scrollbar-thumb, #sideNav.sbn:hover [data-sbn-scroll]::-webkit-scrollbar-thumb, #sideNav.sbn:focus-within [data-sbn-scroll]::-webkit-scrollbar-thumb { background:var(--sbn-line); }',
    // Persistent cue that a region has more content past its edge. The custom
    // properties are driven from JS (0px = no fade on that edge).
    '.sbn-faded { -webkit-mask-image:linear-gradient(to bottom, transparent 0, #000 var(--sbn-ft,0px), #000 calc(100% - var(--sbn-fb,0px)), transparent 100%); mask-image:linear-gradient(to bottom, transparent 0, #000 var(--sbn-ft,0px), #000 calc(100% - var(--sbn-fb,0px)), transparent 100%); }',
    '.sbn-serif { font-family:"Caprasimo", serif; }',
    // Drawer below 1024px, persistent rail from 1024px. The rail is 256px, so
    // pinning it on a portrait tablet (768-1023) left the page 512-767px:
    // that is where the chat composer pushed Send off-screen, Group Chat's
    // thread shrank to 224px and Audit scrolled sideways. Phones and portrait
    // tablets therefore both get the off-canvas drawer, and pages clear the
    // rail with lg:ml-64 (not md:ml-64) to match.
    // !important because most pages still ship their own copy of these rules;
    // a stale `min-width:768px { transform:none !important }` in one of them
    // must not pin the rail over a tablet page again. The shadow belongs to
    // the open drawer only - on the closed one it bled a dark strip down the
    // left edge of every phone screen.
    '@media (max-width:1023px) { #sideNav.sbn { transform:translateX(-100%) !important; transition:transform .25s; z-index:60; box-shadow:none !important; } #sideNav.sbn.open { transform:translateX(0) !important; box-shadow:0 20px 60px rgba(0,0,0,.45) !important; } }',
    '@media (min-width:1024px) { #sideNav.sbn { transform:none !important; } }',
    // Mobile app bar. The drawer rule above hides the rail below 1024px on
    // every page, but only pages that ship their own toggle can open it again
    // — on Knowledge, Reports and Audit a phone had no way to navigate at all.
    // The bar is the fallback: shown only when the page has no VISIBLE toggle
    // of its own (html.sbn-mbar-on), and it reserves its height on body so it
    // never sits on top of a page header.
    '.sbn-mbar { --sbn-bg:#2a241d; --sbn-fg:#efe6d6; display:none; }',
    '.sbn-mbar.sbn-cream { --sbn-bg:#f3eee3; --sbn-fg:#3a2e23; }',
    '.sbn-mbackdrop { display:none; }',
    '@media (max-width:1023px) {',
    '  html.sbn-mbar-on .sbn-mbar { display:flex; position:fixed; left:0; right:0; top:0; z-index:50; height:calc(52px + env(safe-area-inset-top, 0px)); padding:env(safe-area-inset-top, 0px) 12px 0 8px; align-items:center; gap:8px; background:var(--sbn-bg); color:var(--sbn-fg); box-shadow:0 1px 0 rgba(127,127,127,.22); }',
    '  html.sbn-mbar-on body { padding-top:calc(52px + env(safe-area-inset-top, 0px)); }',
    '  .sbn-mbackdrop.sbn-show { display:block; position:fixed; inset:0; z-index:55; background:rgba(0,0,0,.45); }',
    '}',
    '.sbn-mbar-btn { display:inline-flex; align-items:center; justify-content:center; width:44px; height:44px; padding:0; border:none; border-radius:12px; background:transparent; color:inherit; cursor:pointer; -webkit-tap-highlight-color:transparent; }',
    '.sbn-mbar-btn:active { background:rgba(127,127,127,.2); }',
    '.sbn-mbar .sbn-logo { margin-top:0; text-decoration:none; }',
    '.sbn-mbar .sbn-logo svg { width:28px; }',
    '.sbn-mbar .sbn-brand { font-size:21px; }',
    // Short viewports (a 768px laptop is ~720px once browser chrome is taken
    // out) — the full rail needs ~970px, so tighten the chrome around the nav
    // list and cap Recent, which claws back ~190px before scrolling has to
    // hide anything.
    '@media (max-height:860px) {',
    '  .sbn-head { padding:14px 18px 8px; }',
    '  .sbn-logo svg { width:31px; }',
    '  .sbn-brand { font-size:22px; }',
    '  .sbn-brandsub { font-size:9.5px; letter-spacing:.18em; margin-top:5px; }',
    '  .sbn-newwrap { padding:2px 12px 8px; }',
    '  .sbn-newchat { padding:9px; font-size:13px; }',
    '  .sbn-recentwrap { padding:0 12px 8px; }',
    '  .sbn-recentlist { max-height:108px; }',
    '  #sideNav.sbn .sbn-scroll { padding:4px 12px; }',
    '  .sbn-label { padding:5px 12px 3px; }',
    '  .sbn-syslabel { padding-top:12px; }',
    '  .sbn-item { padding:7px 12px; }',
    '  .sbn-foot { padding:8px 12px 10px; }',
    '  .sbn-avatar { width:32px; height:32px; font-size:13px; }',
    '}',
    '@media (max-height:640px) {',
    '  .sbn-brandsub { display:none; }',
    '  .sbn-recentlist { max-height:74px; }',
    '  .sbn-item { padding:6px 12px; font-size:13.5px; }',
    '}'
  ].join('\n');

  function ensureFont() {
    if (document.querySelector('link[href*="Caprasimo"]')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Caprasimo&display=swap';
    document.head.appendChild(l);
  }

  function ensureIcons() {
    if (document.querySelector('link[href*="Material+Symbols"]')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200&display=swap';
    document.head.appendChild(l);
  }

  function navItem(key, href, icon, label) {
    var act = activeKey() === key;
    return '<a class="sbn-item' + (act ? ' sbn-active' : '') + '" href="' + href + '" data-sbn-key="' + key + '"' +
      (act ? ' aria-current="page"' : '') + '>' +
      '<span class="material-symbols-outlined" style="font-size:20px;' + (act ? "font-variation-settings:'FILL' 1;" : '') + '">' + icon + '</span> ' + label + '</a>';
  }
  // Modules that have not shipped yet (Governance, Support) stay out of the
  // rail; set to true to list them again with their SOON badge.
  var SHOW_SOON = false;
  function soonItem(icon, label) {
    if (!SHOW_SOON) return '';
    return '<div class="sbn-item sbn-soon"><span class="material-symbols-outlined" style="font-size:20px;">' + icon + '</span> <span style="flex:1;">' + label + '</span> <span class="sbn-soonbadge">SOON</span></div>';
  }

  function build() {
    var nav = document.getElementById('sideNav');
    if (!nav) return;

    // One <style> for the life of the page — build() re-runs on theme switch.
    var style = document.getElementById('sbnStyle');
    if (!style) {
      style = document.createElement('style');
      style.id = 'sbnStyle';
      document.head.appendChild(style);
    }
    style.textContent = CSS;
    ensureFont();
    ensureIcons();

    // Normalize the shell: same geometry on every page, drawer classes intact.
    nav.classList.add('sbn');
    nav.classList.remove('py-8', 'px-4', 'bg-primary-brown', 'text-cream-bg', 'hidden', 'md:flex');
    if (!nav.classList.contains('flex')) nav.classList.add('flex');

    // Nav theme: espresso (dark, default) or cream (light) — user-switchable,
    // persisted across pages.
    var navTheme = 'espresso';
    try { navTheme = localStorage.getItem('finchat_nav_theme') || 'espresso'; } catch (e) {}
    nav.classList.toggle('sbn-cream', navTheme === 'cream');

    var hooks = window.fcRail || null;
    var sess = getSession() || {};
    var name = sess.name || 'User';
    var role = sess.role || 'user';
    var initials = String(name).split(' ').map(function (w) { return w[0]; }).join('').substring(0, 2).toUpperCase();
    var roleLabel = role === 'admin' ? 'Admin • Internal' : role === 'auditor' ? 'Auditor • Internal' : 'Staff • Internal';

    nav.innerHTML =
      '<div class="sbn-head">' +
        // The brand goes home to chat. Neural Space is a module in the list
        // below like every other page, not the front door.
        '<div class="sbn-logo" title="Home — Chat" onclick="location.href=\'finchat_chat.html\'">' + MASCOT_HEAD + '</div>' +
        '<div style="flex:1; min-width:0;">' +
          '<div class="sbn-serif sbn-brand" style="cursor:pointer;" title="Home — Chat" onclick="location.href=\'finchat_chat.html\'">FinChat</div>' +
        '</div>' +
        '<button class="sbn-themebtn" id="sbnThemeBtn" title="Switch nav theme (espresso / cream)">' +
          '<span class="material-symbols-outlined" style="font-size:16px;">' + (navTheme === 'cream' ? 'dark_mode' : 'light_mode') + '</span>' +
        '</button>' +
        // Drawer only (below 1024px): the backdrop was the one way to close it.
        '<button class="sbn-close" id="sbnClose" type="button" aria-label="Close menu" title="Close menu">' +
          '<span class="material-symbols-outlined" style="font-size:20px;">close</span>' +
        '</button>' +
      '</div>' +
      '<div class="sbn-newwrap">' +
        '<button class="sbn-newchat" id="sbnNewChat">' +
          '<span class="material-symbols-outlined" style="font-size:18px;">add</span> New chat' +
        '</button>' +
      '</div>' +
      '<div class="sbn-recentwrap">' +
        '<div class="sbn-label" style="margin-bottom:2px;">Recent</div>' +
        '<div id="sbnRecent" class="sbn-recentlist" data-sbn-scroll>' +
          '<div style="padding:8px 12px; font-size:12px; color:var(--sbn-muted);">Loading…</div>' +
        '</div>' +
      '</div>' +
      '<div class="sbn-scroll" data-sbn-scroll>' +
        '<div class="sbn-label">Navigation</div>' +
        '<div style="display:flex; flex-direction:column; gap:2px;">' +
          navItem('operations', 'finchat_dashboard.html', 'dashboard', 'Operations') +
          navItem('agents', 'finchat_agents.html', 'smart_toy', 'Agents') +
          navItem('chat', 'finchat_chat.html', 'chat', 'Chat') +
          navItem('groupchat', 'finchat_groupchat.html', 'forum', 'Group Chat') +
          navItem('neuralspace', 'finchat_neuralspace.html', 'scatter_plot', 'Neural Space') +
          navItem('neuralmap', 'finchat_neuralmap.html', 'hub', 'Neural Map') +
          navItem('brainmodel', 'finchat_agentmap.html', 'travel_explore', 'Agent Map') +
          navItem('mindmap', 'finchat_planning.html', 'schema', 'Planning') +
          navItem('reports', 'finchat_reports.html', 'assessment', 'Reports') +
          navItem('knowledge', 'finchat_knowledge.html', 'menu_book', 'Knowledge') +
          soonItem('account_balance', 'Governance') +
        '</div>' +
        '<div class="sbn-label sbn-syslabel">System</div>' +
        '<div style="display:flex; flex-direction:column; gap:2px;">' +
          navItem('settings', 'finchat_settings.html', 'settings', 'Settings') +
          soonItem('help', 'Support') +
        '</div>' +
      '</div>' +
      '<div class="sbn-foot">' +
        // A real <a> so the SPA router intercepts it like any other nav item;
        // the #account hash opens Settings straight on Account & profile.
        '<a class="sbn-item" id="sbnProfile" href="finchat_settings.html#account" title="Account &amp; profile" style="padding:9px 10px; border-radius:14px;">' +
          '<div id="sbnAvatar" class="sbn-serif sbn-avatar">' + esc(initials) + '</div>' +
          '<div style="flex:1; overflow:hidden;">' +
            '<div class="sbn-truncate sbn-uname">' + esc(name) + '</div>' +
            '<div class="sbn-truncate sbn-urole">' + roleLabel + '</div>' +
          '</div>' +
        '</a>' +
      '</div>';

    wireScrollCues(nav);
    revealActive(nav);
    pendingReveal = true; // Recent renders async and shrinks the nav list.

    // Avatar: render cached one, then refresh from the server (it's the source
    // of truth — cached sessions can predate an avatar upload).
    //
    // An uploaded photo's avatar_url is an authenticated path, not a public
    // one, so it cannot go straight into an <img src> — it is fetched with the
    // session token and shown as a blob, the same way chat images are. A Google
    // sign-in picture is an ordinary https URL and is used as-is.
    //
    // avatar_image.js holds the same rule for the pages that also UPLOAD a
    // photo. It is repeated here rather than required, because this file is on
    // all seventeen pages and has no dependencies by design.
    function paintAvatar(src) {
      var el = document.getElementById('sbnAvatar');
      if (!el) return;
      if (src) {
        el.style.background = 'none';
        el.innerHTML = '<img src="' + src + '" alt="" referrerpolicy="no-referrer" style="width:100%;height:100%;object-fit:cover;border-radius:50%;">';
      } else {
        // Back to initials — a removed photo has to actually disappear here,
        // not linger until the cached session is replaced.
        el.style.background = '';
        el.textContent = initials;
      }
    }
    var tok = getToken(sess);
    function setAvatar(url) {
      if (!url) return paintAvatar('');
      if (url.indexOf('/api/auth/avatar/') !== 0) return paintAvatar(url);
      if (!tok) return;
      fetch(API + url, { headers: { 'Authorization': 'Bearer ' + tok } })
        .then(function (r) { return r.ok ? r.blob() : null; })
        .then(function (b) { if (b) paintAvatar(URL.createObjectURL(b)); })
        .catch(function () {});
    }
    // Settings calls these the moment a photo or a name is saved, so the rail
    // updates without a reload.
    window.fcSetRailAvatar = setAvatar;
    window.fcSetRailName = function (newName) {
      if (!newName) return;
      initials = String(newName).split(' ').map(function (w) { return w[0]; }).join('').substring(0, 2).toUpperCase();
      var el = nav.querySelector('#sbnProfile .sbn-uname');
      if (el) el.textContent = newName;
      // Only when initials are what is on screen — a photo must not be wiped
      // by a rename.
      if (!sess.avatar_url) paintAvatar('');
    };

    if (sess.avatar_url) setAvatar(sess.avatar_url);
    if (tok) {
      fetch(API + '/api/auth/me', { headers: { 'Authorization': 'Bearer ' + tok } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (d && d.user && d.user.avatar_url !== sess.avatar_url) {
            setAvatar(d.user.avatar_url);
            try {
              sess.avatar_url = d.user.avatar_url;
              if (sessionStorage.getItem('finchat_user')) sessionStorage.setItem('finchat_user', JSON.stringify(sess));
              if (localStorage.getItem('finchat_session')) localStorage.setItem('finchat_session', JSON.stringify(sess));
            } catch (e) {}
          }
        }).catch(function () {});

      if (!(hooks && typeof hooks.renderRecents === 'function')) refreshRecents(tok);
    }
    // The page's own Recent painter runs even without a token here: Chat
    // resolves its token its own way and knows when it has none.
    if (hooks && typeof hooks.renderRecents === 'function') {
      try { hooks.renderRecents(); } catch (e) {}
    }

    var newBtn = document.getElementById('sbnNewChat');
    if (newBtn) newBtn.onclick = function () {
      if (hooks && typeof hooks.newChat === 'function') {
        nav.classList.remove('open');
        var bd = document.getElementById('navBackdrop');
        if (bd) bd.classList.add('hidden');
        setMobileDrawer(false);
        hooks.newChat();
      } else {
        location.href = 'finchat_chat.html';
      }
    };

    // Theme toggle — persists and rebuilds so every themed element updates.
    var themeBtn = document.getElementById('sbnThemeBtn');
    if (themeBtn) themeBtn.onclick = function () {
      var next = nav.classList.contains('sbn-cream') ? 'espresso' : 'cream';
      try { localStorage.setItem('finchat_nav_theme', next); } catch (e) {}
      build();
    };

    var closeBtn = document.getElementById('sbnClose');
    if (closeBtn) closeBtn.onclick = closeDrawer;

    // Close the drawer when a nav link is tapped (pages bound this to the OLD
    // links before we rebuilt the sidebar). The backdrop is looked up at click
    // time, not captured here: it lives inside the page's <main>, so an SPA
    // navigation replaces it and a reference taken at build time would go stale.
    nav.querySelectorAll('a[href]').forEach(function (a) {
      a.addEventListener('click', function () {
        nav.classList.remove('open');
        var bd = document.getElementById('navBackdrop');
        if (bd) bd.classList.add('hidden');
        setMobileDrawer(false);
      });
    });

    syncMobileBar(navTheme === 'cream');
  }

  // ── Mobile app bar (fallback drawer toggle) ────────────────────────────
  // Pages that open the drawer themselves. Their handlers own #navBackdrop;
  // the bar owns #sbnMBackdrop, so the two never fight over one element.
  var PAGE_TOGGLE = '#navToggle, #nsMenu, [data-nav-toggle]';
  // Below this width the rail is a drawer (see the CSS above).
  var RAIL_MIN = 1024;

  // A page toggle only counts if it is actually drawn. Presence is not
  // enough: a toggle styled `md:hidden` exists at every width but vanishes at
  // 768px, and on a portrait tablet that left the drawer with no way to open.
  function pageToggleVisible() {
    var els = document.querySelectorAll(PAGE_TOGGLE);
    for (var i = 0; i < els.length; i++) {
      var r = els[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
    return false;
  }

  function setMobileDrawer(open) {
    var bd = document.getElementById('sbnMBackdrop');
    // Closing only concerns the bar's own drawer — a page-driven one is left
    // to the page, or this would fight its toggle.
    if (!open && !(bd && bd.classList.contains('sbn-show'))) return;
    var nav = document.getElementById('sideNav');
    if (nav) nav.classList.toggle('open', open);
    if (bd) bd.classList.toggle('sbn-show', open);
    var btn = document.getElementById('sbnMToggle');
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // Idempotent: build() calls it on every theme switch, and syncActive() after
  // every SPA swap — the incoming <main> may or may not carry its own toggle
  // (Settings does, Knowledge and Reports do not), so the bar is re-decided
  // per view rather than once per document.
  function syncMobileBar(cream) {
    if (!document.getElementById('sideNav') || !document.body) return;
    var bar = document.getElementById('sbnMBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'sbnMBar';
      bar.className = 'sbn-mbar';
      bar.innerHTML =
        '<button type="button" class="sbn-mbar-btn" id="sbnMToggle" aria-label="Open navigation" aria-controls="sideNav" aria-expanded="false">' +
          '<span class="material-symbols-outlined" style="font-size:24px;">menu</span>' +
        '</button>' +
        '<a class="sbn-logo" href="finchat_chat.html" title="Home — Chat">' + MASCOT_HEAD + '</a>' +
        '<a class="sbn-serif sbn-brand" href="finchat_chat.html" style="color:inherit; text-decoration:none;">FinChat</a>';
      document.body.insertBefore(bar, document.body.firstChild);

      var bd = document.createElement('div');
      bd.id = 'sbnMBackdrop';
      bd.className = 'sbn-mbackdrop';
      document.body.appendChild(bd);

      bar.querySelector('#sbnMToggle').addEventListener('click', function () {
        var nav = document.getElementById('sideNav');
        setMobileDrawer(!(nav && nav.classList.contains('open')));
      });
      bd.addEventListener('click', function () { setMobileDrawer(false); });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') setMobileDrawer(false);
      });
      // Rotating a tablet to landscape can cross 1024px with the drawer open;
      // the desktop rule then shows the rail but the backdrop would linger.
      // Rotation can also show or hide a page's own toggle, so the bar is
      // re-decided on every resize — synchronously: it is one small query,
      // and a debounce timer is exactly what a backgrounded tab defers.
      window.addEventListener('resize', function () {
        if (window.innerWidth >= RAIL_MIN) setMobileDrawer(false);
        syncMobileBar();
      });
    }
    if (typeof cream === 'boolean') bar.classList.toggle('sbn-cream', cream);
    // On a phone, mobile_ui.js draws the app bar (html.fcm-on) and hides the
    // page's own header — so "no visible toggle" there is expected, not a
    // reason to add this bar as well.
    var phoneShell = document.documentElement.classList.contains('fcm-on') && window.innerWidth < 768;
    var pageOwnsToggle = pageToggleVisible();
    if (pageOwnsToggle) setMobileDrawer(false);
    document.documentElement.classList.toggle('sbn-mbar-on', !pageOwnsToggle && !phoneShell);
  }

  // Whichever opened it — a page toggle (#navBackdrop) or a bar.
  function closeDrawer() {
    var nav = document.getElementById('sideNav');
    if (nav) nav.classList.remove('open');
    var bd = document.getElementById('navBackdrop');
    if (bd) bd.classList.add('hidden');
    setMobileDrawer(false);
  }

  // ── Short-viewport scroll cues ─────────────────────────────────────────
  // The full rail wants ~970px of height; on a 720px viewport the nav list has
  // to scroll. Fade whichever edge still has content past it so that is obvious
  // at rest, and keep it in sync as the rail's boxes resize (Recent loading in,
  // window resize, drawer opening).
  function wireScrollCues(nav) {
    [nav.querySelector('.sbn-scroll'), nav.querySelector('#sbnRecent'), nav].forEach(function (el) {
      if (!el || el.__sbnCues) return;
      el.__sbnCues = true;
      var sync = function () {
        // Ignore a few px of trailing padding — only fade when a real row is cut.
        var over = el.scrollHeight - el.clientHeight;
        if (over <= 10) { el.classList.remove('sbn-faded'); return; }
        el.classList.add('sbn-faded');
        el.style.setProperty('--sbn-ft', el.scrollTop > 4 ? '16px' : '0px');
        el.style.setProperty('--sbn-fb', el.scrollTop < over - 4 ? '18px' : '0px');
      };
      el.__sbnSync = sync; // so programmatic scrolls can refresh without waiting on the event
      el.addEventListener('scroll', sync, { passive: true });
      window.addEventListener('resize', sync);
      if (window.ResizeObserver) new ResizeObserver(sync).observe(el);
      sync();
    });
  }

  // Re-apply the current-page highlight without rebuilding the rail. The SPA
  // router keeps #sideNav alive across navigations, so the highlight painted at
  // build() time would otherwise stay stuck on the page you came FROM. Matching
  // on the nav key (not the href) keeps aliases like Model Lab → Neural Map
  // pointing at the right row.
  function syncActive() {
    var nav = document.getElementById('sideNav');
    if (!nav) return;
    var key = activeKey();
    nav.querySelectorAll('.sbn-item[data-sbn-key]').forEach(function (a) {
      var act = a.getAttribute('data-sbn-key') === key;
      a.classList.toggle('sbn-active', act);
      if (act) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      var icon = a.querySelector('.material-symbols-outlined');
      if (icon) icon.style.fontVariationSettings = act ? "'FILL' 1" : '';
    });
    revealActive(nav);
    syncMobileBar();
  }

  // At short heights the current page's own link can start out below the fold.
  var pendingReveal = false;
  function revealActive(nav) {
    var sc = nav.querySelector('.sbn-scroll');
    var act = sc && sc.querySelector('.sbn-active');
    if (!sc || !act) return;
    var a = act.getBoundingClientRect(), s = sc.getBoundingClientRect();
    if (a.bottom > s.bottom) sc.scrollTop += (a.bottom - s.bottom) + 8;
    else if (a.top < s.top) sc.scrollTop -= (s.top - a.top) + 8;
    else return;
    if (sc.__sbnSync) sc.__sbnSync();
  }

  // ── Recents with actions (copy / rename / delete) on every page ────────
  function copyTextSbn(text) {
    return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch (e) { return false; }
    });
  }

  // Per-tab cache of the Recent list. FinChat is a multi-page app, so without
  // this every navigation re-hits /api/ai-chat/sessions (a ~126ms Supabase
  // round-trip) and flashes "Loading…" before the same rows reappear. We stash
  // the list in sessionStorage — scoped to the tab, so it clears on tab close
  // and never leaks a previous user's conversations into a fresh sign-in — and
  // paint it instantly on the next page, then revalidate in the background.
  var RECENTS_CACHE_KEY = 'finchat_recents_cache';
  var ractCloseBound = false;
  function readRecentsCache(token) {
    try {
      var c = JSON.parse(sessionStorage.getItem(RECENTS_CACHE_KEY) || 'null');
      if (!c || c.token !== token) return null; // stale token → different user
      return c.sessions || null;
    } catch (e) { return null; }
  }
  function writeRecentsCache(token, sessions) {
    try {
      sessionStorage.setItem(RECENTS_CACHE_KEY,
        JSON.stringify({ token: token, sessions: sessions }));
    } catch (e) {}
  }

  function refreshRecents(token) {
    // The cache is canonical at 10 (the chat page's list length); the rail only
    // shows 6, so slice on read and compare on the sliced view.
    var cached = readRecentsCache(token);
    var cached6 = cached ? cached.slice(0, 6) : null;
    // Paint whatever we saw last so the rail never starts on "Loading…".
    if (cached6) renderRecents(cached6, token);

    fetch(API + '/api/ai-chat/sessions', { headers: { 'Authorization': 'Bearer ' + token } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) return;
        var all = (d.sessions || []).slice(0, 10);
        var six = all.slice(0, 6);
        // Skip the repaint (and its scroll-cue reflow) when the visible rows are
        // unchanged — the common case once the cache is warm.
        if (JSON.stringify(six) === JSON.stringify(cached6 || [])) return;
        writeRecentsCache(token, all);
        renderRecents(six, token);
      }).catch(function () {});
  }

  function renderRecents(sessions, token) {
    var list = document.getElementById('sbnRecent');
    if (!list) return;
    // Recent settling to its real height resizes the nav list under it, so
    // re-check the active link once it has.
    var settled = function () {
      if (!pendingReveal) return;
      pendingReveal = false;
      var nav = document.getElementById('sideNav');
      if (nav) revealActive(nav);
    };
    if (!sessions.length) {
      list.innerHTML = '<div style="padding:8px 12px; font-size:12px; color:var(--sbn-muted);">No conversations yet</div>';
      settled();
      return;
    }
    {
      list.innerHTML = sessions.map(function (s) {
          var av = agentBubble(s.persona)
            || '<span style="width:24px; height:24px; border-radius:999px; flex-shrink:0; background:#efe8de; display:inline-flex; align-items:center; justify-content:center; font-size:12px;">' + esc(/^\s*</.test(s.personaAvatar || '') ? '🤖' : (s.personaAvatar || '🤖')) + '</span>';
          return '<a class="sbn-recent" data-sid="' + esc(s.session_id) + '" data-title="' + esc(s.title) + '" href="finchat_chat.html?session=' + encodeURIComponent(s.session_id) + '" title="' + esc(s.title) + ' — ' + esc(s.personaName || s.persona) + '">' +
            av + '<span class="sbn-truncate" style="flex:1; min-width:0;">' + esc(s.title) + '</span>' +
            '<button type="button" class="sbn-rmore" title="Conversation actions" aria-label="Conversation actions"><span class="material-symbols-outlined" style="font-size:18px;">more_horiz</span></button>' +
            '<span class="sbn-ract">' +
              '<button data-act="copy" title="Copy conversation text"><span class="material-symbols-outlined" style="font-size:14px;">content_copy</span></button>' +
              '<button data-act="rename" title="Rename conversation"><span class="material-symbols-outlined" style="font-size:14px;">edit</span></button>' +
              '<button data-act="delete" title="Delete conversation"><span class="material-symbols-outlined" style="font-size:14px;">delete</span></button>' +
            '</span></a>';
        }).join('');
        settled();
        // Touch: "⋯" swaps that row's title for its actions; one row at a time.
        list.querySelectorAll('.sbn-rmore').forEach(function (m) {
          m.addEventListener('click', function (ev) {
            ev.preventDefault(); ev.stopPropagation();
            var row = m.closest('.sbn-recent');
            list.querySelectorAll('.sbn-ract-open').forEach(function (r) { if (r !== row) r.classList.remove('sbn-ract-open'); });
            row.classList.toggle('sbn-ract-open');
          });
        });
        if (!ractCloseBound) {
          ractCloseBound = true; // once per document; the list is rebuilt on theme switch
          document.addEventListener('click', function (ev) {
            if (ev.target.closest && ev.target.closest('.sbn-ract, .sbn-rmore')) return;
            document.querySelectorAll('#sbnRecent .sbn-ract-open').forEach(function (r) { r.classList.remove('sbn-ract-open'); });
          });
        }
        list.querySelectorAll('.sbn-ract button').forEach(function (b) {
          b.addEventListener('click', function (ev) {
            ev.preventDefault(); ev.stopPropagation();
            var a = b.closest('[data-sid]');
            var sid = a.getAttribute('data-sid');
            var act = b.getAttribute('data-act');
            var H = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
            if (act === 'rename') {
              var title = prompt('Rename conversation:', a.getAttribute('data-title') || '');
              if (!title || !title.trim()) return;
              fetch(API + '/api/ai-chat/sessions/' + sid, { method: 'PATCH', headers: H, body: JSON.stringify({ title: title.trim() }) })
                .then(function (r) { if (r.ok) { try { sessionStorage.removeItem(RECENTS_CACHE_KEY); } catch (e) {} refreshRecents(token); } });
            } else if (act === 'delete') {
              if (!confirm('Delete this conversation? This cannot be undone.')) return;
              fetch(API + '/api/ai-chat/sessions/' + sid, { method: 'DELETE', headers: H })
                .then(function (r) { if (r.ok) { try { sessionStorage.removeItem(RECENTS_CACHE_KEY); } catch (e) {} refreshRecents(token); } });
            } else if (act === 'copy') {
              fetch(API + '/api/ai-chat/history/' + sid, { headers: H })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (d) {
                  if (!d) return;
                  var text = (d.messages || []).map(function (m) {
                    var who = m.role === 'user' ? 'You' : ((d.persona && d.persona.name) || m.persona || 'Agent');
                    return who + ': ' + (m.content || '').replace(/^\[(Plato|Aurelius|Atlas|Rasha|Nova|System)\]\s*/i, '');
                  }).join('\n\n');
                  copyTextSbn(text).then(function (ok) {
                    b.title = ok ? 'Copied!' : 'Copy failed';
                    var icon = b.querySelector('span');
                    if (icon && ok) { icon.textContent = 'check'; setTimeout(function () { icon.textContent = 'content_copy'; }, 1500); }
                  });
                });
            }
          });
        });
    }
  }

  // The rail owns its own active-state contract; spa_router.js calls syncActive()
  // after a view swap rather than guessing at the class names.
  // recentsPainted(): a page that paints Recent itself calls this afterwards,
  // since Recent settling resizes the nav list under it.
  window.fcSidebarNav = {
    rebuild: build, syncActive: syncActive,
    // For drawn-elsewhere toggles (mobile_ui.js's app bar, Chat's phone header).
    openDrawer: function () { setMobileDrawer(true); },
    closeDrawer: closeDrawer,
    recentsPainted: function () {
      var nav = document.getElementById('sideNav');
      if (nav) revealActive(nav);
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
