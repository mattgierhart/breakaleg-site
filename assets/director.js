/* Director portal (BR-037, FEA-061, SCR-015..SCR-019). Plain JS, no build. Talks to /api/director/* and /auth/*.
   Views by hash: #/ my shows, #/show/<id>, #/show/<id>/upload. Families' contact details never pass through us:
   Email and Text open the director's own Mail or Messages. */
(function () {
  'use strict';
  var main = document.getElementById('main');
  var me = null; // { director, shows, newShowUrl }

  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var shortLink = function (link) { return String(link).replace(/^https:\/\//, ''); };
  var fmtDate = function (iso, withYear) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString(undefined, withYear ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' });
  };
  // endsAt is the end of that day in Hawaii (UTC-10); show the calendar day the director picked.
  var endDay = function (iso) {
    if (!iso) return '';
    var d = new Date(Date.parse(iso) - 10 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  };
  var fmtEnd = function (iso) {
    var day = endDay(iso);
    if (!day) return '';
    return new Date(day + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  };
  var plural = function (n, one, many) { return n + ' ' + (n === 1 ? one : many); };

  var STATUS = {
    live: ['Live', 'dp-ok'],
    awaiting_script: ['Needs your script', 'dp-wait'],
    setting_up: ['Setting up', 'dp-wait'],
    ended: ['Ended', 'dp-off'],
    revoked: ['Turned off', 'dp-off'],
  };
  var pill = function (status) {
    var s = STATUS[status] || [status, 'dp-off'];
    return '<span class="dp-pill ' + s[1] + '">' + esc(s[0]) + '</span>';
  };

  async function call(path, opts) {
    var res = await fetch('/api/director/' + path, Object.assign({ credentials: 'same-origin', headers: { Accept: 'application/json' } }, opts || {}));
    var body = {};
    try { body = await res.json(); } catch (e) { /* empty */ }
    if (res.status === 401) { showSignIn(body.providers || {}); throw new Error('signed_out'); }
    if (!res.ok) { var err = new Error(body.message || 'Something went wrong. Try again in a minute.'); err.code = body.error; throw err; }
    return body;
  }

  function setSignedIn(on) {
    document.querySelectorAll('[data-signed-in]').forEach(function (el) { el.hidden = !on; });
    var who = document.querySelector('.dp-who');
    if (who) who.textContent = on && me ? me.director.email : '';
  }

  function msg(kind, text) { return '<p class="dp-msg ' + kind + '" role="' + (kind === 'err' ? 'alert' : 'status') + '">' + esc(text) + '</p>'; }

  // ---------- sign in (SCR-015) ----------

  var SIGNIN_PROBLEMS = {
    expired: 'That sign-in link or window has expired. Try again.',
    failed: 'We could not finish signing you in. Try again, or use another way below.',
    unverified: 'That account has no confirmed email address. Try another way below.',
  };

  function showSignIn(providers) {
    me = null;
    setSignedIn(false);
    var problem = new URLSearchParams(location.search).get('signin');
    var any = providers.google || providers.apple || providers.email;
    var html = '<div class="dp-signin"><div class="dp-card">'
      + '<p class="dp-eyebrow">Directors</p><h1>Sign in to your shows</h1>'
      + '<p class="dp-sec">Use the email you ordered your Cast Pack with, and your shows are waiting. No password.</p>'
      + (problem && SIGNIN_PROBLEMS[problem] ? msg('err', SIGNIN_PROBLEMS[problem]) : '');
    if (providers.google) html += '<a class="btn dp-provider dp-google" href="/auth/google/start">' + G_LOGO + 'Continue with Google</a>';
    if (providers.apple) html += '<a class="btn dp-provider dp-apple" href="/auth/apple/start">' + A_LOGO + 'Continue with Apple</a>';
    if (providers.email) {
      html += (providers.google || providers.apple ? '<div class="dp-or">or</div>' : '')
        + '<form id="email-form"><label class="dp-field">Email<input class="dp-input" type="email" name="email" autocomplete="email" required></label>'
        + '<button class="btn btn-blue" style="width:100%" type="submit">Email me a sign-in link</button></form><div id="email-msg"></div>';
    }
    if (!any) html += msg('err', 'Sign-in is not switched on yet. Email developer@gearheartai.org and we will set up your show for you.');
    html += '<p class="dp-note">Gmail or Google Workspace school account? Use Google. Using Sign in with Apple with "Hide My Email"? Your shows from an earlier order show up here once you add a new show while signed in, or email us and we will move them.</p>'
      + '</div><p class="dp-sec" style="text-align:center">No Cast Pack yet? <a href="../cast-pack/">Get one for $19</a>. You sign in the same way.</p></div>';
    main.innerHTML = html;
    var form = document.getElementById('email-form');
    if (form) form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var email = form.email.value.trim();
      var out = document.getElementById('email-msg');
      form.querySelector('button').disabled = true;
      try {
        var res = await fetch('/auth/email/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email }) });
        var body = await res.json().catch(function () { return {}; });
        if (res.ok) out.innerHTML = msg('ok', 'Check your email. We sent a link to ' + email + '. It works for 15 minutes. Nothing came? Check spam; a school filter can hold it for a few minutes.');
        else if (body.error === 'too_soon') out.innerHTML = msg('err', 'We just sent you a link. Wait a minute before asking for another.');
        else out.innerHTML = msg('err', 'Check the email address and try again.');
      } catch (err) { out.innerHTML = msg('err', 'Something went wrong. Try again in a minute.'); }
      form.querySelector('button').disabled = false;
    });
  }

  var G_LOGO = '<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
  var A_LOGO = '<svg width="18" height="20" viewBox="0 0 17 20" aria-hidden="true"><path fill="currentColor" d="M14.1 10.6c0-2.6 2.1-3.8 2.2-3.9-1.2-1.8-3.1-2-3.7-2-1.6-.2-3.1.9-3.9.9-.8 0-2-.9-3.4-.9C3.6 4.8 2 5.8 1.1 7.4c-1.9 3.2-.5 8 1.3 10.6.9 1.3 1.9 2.7 3.3 2.6 1.3-.1 1.8-.9 3.4-.9s2 .9 3.4.8c1.4 0 2.3-1.3 3.2-2.6 1-1.5 1.4-2.9 1.4-3-.1 0-2.8-1-3-4.3zM11.6 3c.7-.9 1.2-2.1 1.1-3.3-1 0-2.3.7-3 1.6-.7.8-1.2 2-1.1 3.2 1.1.1 2.3-.6 3-1.5z"/></svg>';

  // ---------- my shows (SCR-016) ----------

  function showLine(s) {
    var meta;
    if (s.status === 'live') meta = 'Version ' + s.version + (s.scriptAt ? ' · changed ' + fmtDate(s.scriptAt) : '') + ' · ' + plural(s.downloads, 'download', 'downloads');
    else if (s.status === 'setting_up') meta = 'Script received · we are setting it up, usually within 1 working day';
    else if (s.status === 'awaiting_script') meta = 'Upload your script to get your cast started';
    else meta = (s.endsAt ? 'Ended ' + fmtEnd(s.endsAt) + ' · ' : '') + 'code turned off · ' + plural(s.downloads, 'download', 'downloads');
    var action = s.status === 'awaiting_script'
      ? '<a class="btn btn-primary btn-small" href="#/show/' + esc(s.id) + '/upload">Upload script</a>'
      : '<span class="dp-code" style="font-size:17px">' + esc(s.code) + '</span>';
    return '<li><a class="dp-name" href="#/show/' + esc(s.id) + '">' + esc(s.name || 'New show') + '</a>' + pill(s.status) + action
      + '<span class="dp-meta">' + esc(s.partner ? s.partner + ' · ' : '') + esc(meta) + '</span></li>';
  }

  function viewShows() {
    var shows = me.shows;
    var html = '<div class="dp-head"><div><p class="dp-eyebrow">' + esc(me.director.name || me.director.email) + '</p><h1>My shows</h1></div>'
      + '<a class="btn btn-primary" href="' + esc(me.newShowUrl) + '">+ New show, $19</a></div>';
    var paid = new URLSearchParams(location.search).get('order');
    if (paid) html += msg('ok', 'Thanks for your order. Your new show appears here within a minute; refresh the page if it is not here yet.');
    if (!shows.length) {
      html += '<div class="dp-card dp-empty"><h2>No shows yet</h2><p class="dp-sec">Each show is its own Cast Pack: one script, one code for your whole cast, $19, any cast size.</p>'
        + '<p><a class="btn btn-primary" href="' + esc(me.newShowUrl) + '">Get a Cast Pack</a></p>'
        + '<p class="dp-note">Already ordered with a different email? Sign out and sign in with that email, or email developer@gearheartai.org.</p></div>';
    } else {
      html += '<div class="dp-card"><ul class="dp-shows">' + shows.map(showLine).join('') + '</ul></div>';
    }
    html += '<p class="dp-note">Each show is its own Cast Pack: one script, $19, any cast size. All buying happens here on the website, never in the app.</p>';
    main.innerHTML = html;
    document.title = 'My shows · Break a Leg for directors';
  }

  // ---------- show page (SCR-017) ----------

  function scriptCard(s) {
    if (s.status === 'awaiting_script') {
      return '<div class="dp-card"><h2>Script</h2><p>Upload the script you already have. A PDF or Word file is best. We set it up and email you when it is ready to check, usually within 1 working day.</p>'
        + '<a class="btn btn-primary" href="#/show/' + esc(s.id) + '/upload">Upload your script</a></div>';
    }
    if (s.status === 'setting_up') {
      return '<div class="dp-card"><h2>Script</h2><p>' + pill('setting_up') + ' We have your files and are setting up the script. We email you when it is ready to check, usually within 1 working day.</p>'
        + (s.uploads.length ? '<ul class="dp-files">' + s.uploads.map(function (u) { return '<li>' + esc(u.name) + ' <span class="dp-sec">· ' + esc(fmtDate(u.at)) + '</span></li>'; }).join('') + '</ul>' : '')
        + '<p class="dp-row" style="margin-top:12px"><a class="btn btn-ghost btn-small" href="#/show/' + esc(s.id) + '/upload">Add more pages</a></p></div>';
    }
    var details = [];
    if (s.characters) details.push(plural(s.characters, 'character', 'characters'));
    if (s.scenes) details.push(plural(s.scenes, 'scene', 'scenes'));
    return '<div class="dp-card"><h2>Script</h2><p><b>Version ' + esc(s.version) + '</b>' + (details.length ? ' · ' + esc(details.join(' · ')) : '') + '</p>'
      + '<p class="dp-sec">Changed ' + esc(fmtDate(s.scriptAt, true)) + '. Families get changes the next time they open the script in the app.</p>'
      + (s.uploads.length ? '<p class="dp-note">' + pill('setting_up') + ' We are setting up the files you sent on ' + esc(fmtDate(s.uploads[s.uploads.length - 1].at)) + '.</p>' : '')
      + (s.status === 'live' ? '<div class="dp-row"><a class="btn btn-ghost btn-small" href="#/show/' + esc(s.id) + '/upload">Upload changes</a>'
        + '<a class="btn btn-ghost btn-small" href="' + esc(s.link) + '">Check it on my iPad</a></div>' : '')
      + '</div>';
  }

  function viewShow(s, notice) {
    var live = s.status === 'live';
    var html = '<p class="dp-crumb"><a href="#/">My shows</a> / ' + esc(s.name) + '</p>'
      + (notice ? msg('ok', notice) : '')
      + '<div class="dp-head"><div><h1>' + esc(s.name || 'New show') + ' ' + pill(s.status) + '</h1><p class="dp-sec" style="margin:0">'
      + esc([s.partner, s.offBook ? 'off book ' + s.offBook : ''].filter(Boolean).join(' · ')) + '</p></div>'
      + (live ? '<button class="btn btn-primary" data-act="invite">Invite families</button>' : '') + '</div>'
      + '<div class="dp-grid"><div>'
      + scriptCard(s)
      + '<div class="dp-card"><h2>Show code for families</h2><p class="dp-code">' + esc(s.code) + '</p>'
      + '<p class="dp-sec">' + esc(shortLink(s.link)) + ' · one code for your whole cast, any size</p>'
      + (live ? '<div class="dp-row"><button class="btn btn-primary btn-small" data-act="invite">Invite families</button><button class="btn btn-ghost btn-small" data-act="copy-link">Copy link</button><button class="btn btn-ghost btn-small" data-act="print">Print QR handout</button></div>'
        : (s.status === 'ended' || s.status === 'revoked' ? '<p class="dp-note">This code is turned off. Families keep the script already on their iPad.</p>' : '<p class="dp-note">The code starts working once your script is set up. Wait for our ready email before you share it.</p>'))
      + '</div></div><div>'
      + '<div class="dp-card"><h2>Downloads</h2><p class="dp-big">' + esc(s.downloads) + '</p><p class="dp-note">Every time an iPad got the script, updates included. A rough sign of use, not a head count.</p></div>'
      + '<div class="dp-card"><h2>Show details</h2><form id="edit-form">'
      + '<label class="dp-field">Show name<input class="dp-input" name="name" maxlength="120" required value="' + esc(s.name) + '"></label>'
      + '<label class="dp-field">Group or school<input class="dp-input" name="partner" maxlength="120" value="' + esc(s.partner) + '"></label>'
      + '<label class="dp-field">Last day the code works<input class="dp-input" type="date" name="endsOn" value="' + esc(endDay(s.endsAt)) + '"></label>'
      + '<p class="dp-note">After this day the code stops working. Families keep the script on their iPad. Leave it empty to keep the code on.</p>'
      + '<button class="btn btn-ghost btn-small" type="submit">Save</button><span id="edit-msg"></span></form></div>'
      + '</div></div>';
    main.innerHTML = html;
    document.title = s.name + ' · Break a Leg for directors';

    main.querySelectorAll('[data-act="invite"]').forEach(function (b) { b.addEventListener('click', function () { openInvite(s); }); });
    var copy = main.querySelector('[data-act="copy-link"]');
    if (copy) copy.addEventListener('click', function () { copyText(s.link, copy); });
    var print = main.querySelector('[data-act="print"]');
    if (print) print.addEventListener('click', function () { printHandout(s); });
    var form = document.getElementById('edit-form');
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var out = document.getElementById('edit-msg');
      try {
        var r = await call('shows/' + encodeURIComponent(s.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: form.name.value, partner: form.partner.value, endsOn: form.endsOn.value }) });
        replaceShow(r.show);
        viewShow(r.show, 'Saved.');
      } catch (err) { if (err.message !== 'signed_out') out.innerHTML = msg('err', err.message); }
    });
  }

  function replaceShow(show) {
    if (!me) return;
    me.shows = me.shows.map(function (x) { return x.id === show.id ? show : x; });
  }

  // ---------- upload (SCR-018) ----------

  function viewUpload(s, error) {
    var html = '<p class="dp-crumb"><a href="#/">My shows</a> / <a href="#/show/' + esc(s.id) + '">' + esc(s.name) + '</a> / Upload</p>'
      + '<h1>Upload your script</h1><p class="dp-sec">Upload the script you already have as a PDF or Word file. We turn it into your show and email you when it is ready to check.</p>'
      + (error ? msg('err', error) : '')
      + '<div class="dp-grid"><form class="dp-card" id="up-doc"><p class="dp-eyebrow">Recommended · ready to check within 1 working day</p><h2>PDF or Word file</h2>'
      + '<p class="dp-sec">Photos of pages work too, but a PDF or Word file gives the cleanest script.</p>'
      + dropZone('files', '.pdf,.doc,.docx,.jpg,.jpeg,.png,.heic,application/pdf,image/*', true, 'Drop a PDF or Word file, or photos of the pages')
      + (s.status === 'live' ? '<p class="dp-note">A new draft of a show that is already live arrives as a second script on families\' shelves. Small fixes are better made in the app (right).</p>' : '')
      + rightsBox() + '<button class="btn btn-primary" type="submit">Upload</button></form>'
      + '<form class="dp-card" id="up-file"><p class="dp-eyebrow">Already in the app? Live in seconds</p><h2>A Break a Leg file (.breakaleg)</h2>'
      + '<p class="dp-sec">Scan and fix the script in the app on your iPad, then Fix Lines › Versions › Share (it asks a grown-up first). Upload changes the same way: fix lines in the app, share, upload here.</p>'
      + dropZone('file', '.breakaleg,application/json', false, 'Drop the .breakaleg file here')
      + '<p class="dp-note">Same script with changes: families see "Director\'s changes" and keep their progress.</p>'
      + rightsBox() + '<button class="btn btn-blue" type="submit">Upload</button></form></div>';
    main.innerHTML = html;
    document.title = 'Upload · ' + s.name;
    wireDrop(main);

    var send = async function (form, path, field) {
      var input = form.querySelector('input[type=file]');
      var fd = new FormData();
      if (!input.files.length) { viewUpload(s, field === 'file' ? 'Choose a .breakaleg file.' : 'Choose a PDF or Word file, or photos of the pages.'); return; }
      Array.prototype.forEach.call(input.files, function (f) { fd.append(field, f); });
      if (form.querySelector('input[name=rights]').checked) fd.set('rights', 'yes');
      var btn = form.querySelector('button[type=submit]');
      btn.disabled = true; btn.textContent = 'Uploading…';
      try {
        var r = await call('shows/' + encodeURIComponent(s.id) + '/' + path, { method: 'POST', body: fd });
        replaceShow(r.show);
        history.pushState(null, '', '#/show/' + s.id); // no hashchange: keep the notice
        viewShow(r.show, field === 'file' ? 'Uploaded. Your script is live: families get it the next time they open the link or the app.' : 'Got it. We are setting up your script and will email you when it is ready to check, usually within 1 working day.');
      } catch (err) { if (err.message !== 'signed_out') viewUpload(s, err.message); }
    };
    document.getElementById('up-doc').addEventListener('submit', function (e) { e.preventDefault(); send(e.target, 'uploads', 'files'); });
    document.getElementById('up-file').addEventListener('submit', function (e) { e.preventDefault(); send(e.target, 'script', 'file'); });
  }

  function rightsBox() {
    return '<label class="dp-check"><input type="checkbox" name="rights" value="yes" required><span>I have the right to share this script with my cast as digital copies (for example, my performance license allows it, or the play is mine or in the public domain).</span></label>';
  }

  function dropZone(name, accept, multiple, label) {
    return '<label class="dp-drop"><input type="file" name="' + name + '" accept="' + accept + '"' + (multiple ? ' multiple' : '') + '>'
      + '<b>' + esc(label) + '</b><br><span class="dp-sec">or tap to choose</span><ul class="dp-files"></ul></label>';
  }

  function wireDrop(root) {
    root.querySelectorAll('.dp-drop').forEach(function (zone) {
      var input = zone.querySelector('input');
      var list = zone.querySelector('.dp-files');
      var show = function () { list.innerHTML = Array.prototype.map.call(input.files, function (f) { return '<li>' + esc(f.name) + ' <span class="dp-sec">· ' + Math.max(1, Math.round(f.size / 1024)) + ' KB</span></li>'; }).join(''); };
      input.addEventListener('change', show);
      zone.addEventListener('dragover', function (e) { e.preventDefault(); zone.classList.add('is-over'); });
      zone.addEventListener('dragleave', function () { zone.classList.remove('is-over'); });
      zone.addEventListener('drop', function (e) {
        e.preventDefault(); zone.classList.remove('is-over');
        try { input.files = e.dataTransfer.files; } catch (err) { /* older browsers: tap to choose */ }
        show();
      });
    });
  }

  // ---------- invite (SCR-019) ----------

  function inviteText(s) {
    var sign = me && me.director.name ? '\n\n' + me.director.name : '';
    return 'Hi! Here is our script for ' + s.name + '. On your child\'s iPad, get the free Break a Leg app, then tap this link:\n'
      + s.link + '\n\nOr type this code in the app: ' + s.code + sign;
  }

  function openInvite(s) {
    var text = inviteText(s);
    var subject = 'Our script for ' + s.name;
    var d = document.createElement('dialog');
    d.className = 'dp-dialog';
    d.setAttribute('aria-label', 'Invite families');
    d.innerHTML = '<div class="dp-dbody"><div class="dp-row" style="justify-content:space-between"><h2 style="margin:0">Invite families</h2><button class="btn btn-ghost btn-small" data-x>Close</button></div>'
      + '<p class="dp-sec">Every family gets the same link and show code. Send it to one family, a few, or your whole parent list.</p>'
      + '<label class="dp-field">Message they get<textarea class="dp-input" id="inv-text">' + esc(text) + '</textarea></label>'
      + '<div class="dp-row">'
      + '<a class="btn btn-primary btn-small" id="inv-mail">Email</a>'
      + '<a class="btn btn-ghost btn-small" id="inv-sms">Text</a>'
      + (navigator.share ? '<button class="btn btn-ghost btn-small" id="inv-share">Share…</button>' : '')
      + '<button class="btn btn-ghost btn-small" id="inv-copy">Copy message</button></div>'
      + '<p class="dp-note">Email and Text open your own Mail or Messages with the message filled in. We never see the address or number.</p>'
      + '<h2 style="margin-top:18px">For the whole cast at once</h2><p class="dp-sec">Paste the message into your parent email list or class app, or print a QR handout for the first rehearsal.</p>'
      + '<div class="dp-qr" id="inv-qr"></div><div class="dp-row" style="justify-content:center"><button class="btn btn-ghost btn-small" id="inv-print">Print QR handout</button></div></div>';
    document.body.appendChild(d);
    var area = d.querySelector('#inv-text');
    var refresh = function () {
      d.querySelector('#inv-mail').href = 'mailto:?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(area.value);
      // iOS uses "&body=", others "?body="; "sms:&body=" works on iOS and Android.
      d.querySelector('#inv-sms').href = 'sms:' + (/iPhone|iPad|Mac/.test(navigator.userAgent) ? '&' : '?') + 'body=' + encodeURIComponent(area.value);
    };
    area.addEventListener('input', refresh);
    refresh();
    d.querySelector('#inv-qr').innerHTML = qrSvg(s.link);
    var share = d.querySelector('#inv-share');
    if (share) share.addEventListener('click', function () { navigator.share({ title: subject, text: area.value }).catch(function () {}); });
    d.querySelector('#inv-copy').addEventListener('click', function (e) { copyText(area.value, e.target); });
    d.querySelector('#inv-print').addEventListener('click', function () { printHandout(s); });
    d.querySelector('[data-x]').addEventListener('click', function () { d.close(); });
    d.addEventListener('close', function () { d.remove(); });
    d.showModal();
  }

  function qrSvg(text) {
    if (typeof window.qrcode !== 'function') return '';
    var qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true, alt: 'QR code for ' + text });
  }

  function printHandout(s) {
    var h = document.getElementById('handout');
    h.innerHTML = '<p>' + esc(s.partner || '') + '</p><h1>' + esc(s.name) + '</h1><p>Rehearse your lines at home with Break a Leg</p>'
      + '<div class="hq">' + qrSvg(s.link) + '</div>'
      + '<ol><li>On your child\'s iPad, get <b>Break a Leg</b> free from the App Store.</li>'
      + '<li>Open the iPad Camera and point it at this code, then tap the link.</li>'
      + '<li>The script opens in the app. Pick your part and start rehearsing.</li></ol>'
      + '<p>No camera handy? Open <b>' + esc(shortLink(s.link)) + '</b><br>or type this code in the app:</p><p class="hc">' + esc(s.code) + '</p>'
      + '<p style="font-size:13px;margin-top:24px">Break a Leg needs an iPad with iPadOS 26 or newer. Help: break-a-leg.app/cast-pack/help</p>';
    window.print();
  }

  async function copyText(text, btn) {
    try { await navigator.clipboard.writeText(text); } catch (e) {
      var t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); } catch (e2) { /* nothing more to try */ }
      t.remove();
    }
    var was = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(function () { btn.textContent = was; }, 1500);
  }

  // ---------- routing ----------

  async function load() {
    me = await call('me');
    setSignedIn(true);
  }

  async function route() {
    var parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    try {
      if (!me) await load();
      if (parts[0] === 'show' && parts[1]) {
        var s = me.shows.find(function (x) { return x.id === parts[1]; });
        if (!s) s = (await call('shows/' + encodeURIComponent(parts[1]))).show;
        if (parts[2] === 'upload') viewUpload(s); else viewShow(s);
      } else {
        if (new URLSearchParams(location.search).get('order')) await load(); // just paid: fetch fresh
        viewShows();
      }
      window.scrollTo(0, 0);
    } catch (err) {
      if (err.message === 'signed_out') return;
      main.innerHTML = msg('err', err.code === 'not_found' ? 'We could not find that show in your account.' : err.message) + '<p><a href="#/">Back to my shows</a></p>';
    }
  }

  window.addEventListener('hashchange', route);
  route();
})();
