/* global window, document, navigator, history, setTimeout, clearTimeout, AbortController */
// Same-origin and small (T-2080, REQ-INS-031). Runs /welcome#<token>: open, phone, code, details, partner, done.
// - The token is read from the fragment, which no server sees, and taken out of the address bar. It, the page session and what was typed
//   live in this closure and in the fields: nothing is stored, logged or put in an address, and all of it is gone when the page closes.
// - It holds no text: each line it shows is in the markup, in both languages, and is written with textContent.
// - A call is a POST with a `text/plain` JSON body and no header of our own, so the browser sends no preflight (the API has no OPTIONS
//   route). A redirect is refused, or the body could follow it to another address.
// - Both languages' steps move together; only the shown one is typed in, and a change of language carries the values over.
(function () {
  var root = document.getElementById('join');
  if (!root) return;
  var TOKEN = /^#([A-Za-z0-9_-]{43})$/;
  var DETAILS = ['firstName', 'lastName', 'email', 'dateOfBirth', 'category'];
  var FIELDS = ['phone', 'code'].concat(DETAILS);
  var WAIT_MS = 30000;
  var api = root.getAttribute('data-api');

  var lang, step, token, institution, phone, otpId, session;
  /** The submission that got no clear answer: it may have been received, and is sent again as it was. */
  var unsure;
  var busy = false;

  var each = function (selector, fn) {
    Array.prototype.forEach.call(root.querySelectorAll(selector), fn);
  };
  var inLang = function (l, selector) {
    return root.querySelectorAll('[data-l="' + l + '"] ' + selector);
  };

  // The fields. The category is a set of radio buttons; the others are one input each.
  var get = function (l, name) {
    if (name !== 'category') return inLang(l, '[data-join-field="' + name + '"]')[0].value;
    var on = Array.prototype.filter.call(inLang(l, 'input[type="radio"]'), function (r) {
      return r.checked;
    })[0];
    return on ? on.value : '';
  };
  var put = function (l, name, value) {
    if (name !== 'category') inLang(l, '[data-join-field="' + name + '"]')[0].value = value;
    else Array.prototype.forEach.call(inLang(l, 'input[type="radio"]'), function (r) {
      r.checked = r.value === value;
    });
  };
  var empty = function (names) {
    names.forEach(function (name) {
      put('en', name, '');
      put('he', name, '');
    });
  };

  var setLang = function (next) {
    if (lang && lang !== next) FIELDS.forEach(function (name) {
      put(next, name, get(lang, name));
    });
    lang = next;
    var html = document.documentElement;
    html.setAttribute('lang', lang);
    html.setAttribute('dir', lang === 'he' ? 'rtl' : 'ltr');
    html.setAttribute('data-lang', lang);
  };

  /** Takes the line about JavaScript away, and shows the one about the link being opened or takes that away too. */
  var reveal = function (opening) {
    each('[data-join-noscript]', function (n) {
      n.hidden = true;
    });
    each('[data-join-opening]', function (n) {
      n.hidden = !opening;
    });
  };
  var show = function (next) {
    if (step === next) return;
    var first = step === undefined;
    step = next;
    reveal();
    each('[data-join]', function (n) {
      n.hidden = n.getAttribute('data-join') !== step;
    });
    var heading = inLang(lang, '[data-join="' + step + '"] h2')[0];
    heading.setAttribute('tabindex', '-1');
    if (!first) heading.focus(); // a screen reader reads the new step out
  };

  /** Writes a line of the status place; `say()` empties it. */
  var say = function (line) {
    each('[data-join-status]', function (n) {
      n.textContent = line ? n.getAttribute('data-' + line) : '';
    });
  };
  var flag = function (name) {
    each('[data-join-error="' + name + '"]', function (n) {
      n.textContent = n.getAttribute('data-text');
    });
    each('[data-join-field="' + name + '"]', function (n) {
      n.setAttribute('aria-invalid', 'true');
    });
  };
  /** Marks the fields and moves to the first. */
  var wrong = function (names) {
    names.forEach(flag);
    inLang(lang, names[0] === 'category' ? 'input[type="radio"]' : '[data-join-field="' + names[0] + '"]')[0].focus();
  };
  var clearMessages = function () {
    say();
    each('[data-join-error], [data-join-sent]', function (n) {
      n.textContent = '';
    });
    each('[data-join-field]', function (n) {
      n.removeAttribute('aria-invalid');
    });
  };

  /** The last step: nothing the page held is needed any more. */
  var finish = function (last, reason) {
    token = phone = otpId = session = unsure = undefined;
    empty(FIELDS);
    each('[data-join-gone]', function (n) {
      n.hidden = n.getAttribute('data-join-gone') !== reason;
    });
    show(last);
  };

  /** One call: its status and body. No answer, or a good one that cannot be read, is status 0. */
  var call = function (path, body) {
    var abort = new AbortController();
    var timer = setTimeout(function () {
      abort.abort();
    }, WAIT_MS);
    return fetch(api + path, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: body,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: abort.signal,
    })
      .then(function (r) {
        return r.json().then(
          function (b) {
            return { status: r.status, body: b || {} };
          },
          function () {
            return { status: r.ok ? 0 : r.status, body: {} };
          },
        );
      })
      .catch(function () {
        return { status: 0, body: {} };
      })
      .then(function (answer) {
        clearTimeout(timer);
        return answer;
      });
  };
  /** What every call's failures have in common. `limited` is the line for a 429, whose cure differs from call to call. */
  var failed = function (answer, limited) {
    if (answer.status === 404) finish('gone', unsure ? 'unsure' : 'invalid');
    else if (answer.status === 429) say(limited);
    else say(answer.status === 0 ? 'offline' : 'server');
  };

  /** One thing at a time: every button is off until it ends, and a second tap does nothing. */
  var run = function (action) {
    if (busy) return;
    var lock = function (on) {
      busy = on;
      each('button', function (b) {
        b.disabled = on;
      });
    };
    lock(true);
    clearMessages();
    Promise.resolve()
      .then(action)
      .catch(function () {
        say('server');
      })
      .then(function () {
        lock(false);
      });
  };

  /**
   * E.164, or nothing where the country would be a guess. The same reading as the app's (`apps/mobile/src/phone.ts`): an Israeli mobile
   * and a North American number may be typed the local way.
   */
  var toE164 = function (raw) {
    var bare = raw.replace(/[\s\p{Pd}\u2212.()[\]\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '');
    var international = /^(?:\+|00|011(?=\d{10}))(\d+)$/.exec(bare);
    if (international) {
      var number = '+' + international[1];
      if (/\(\s*0\s*\)/.test(raw) || !/^\+[1-9]\d{6,14}$/.test(number)) return undefined;
      if (/^\+1/.test(number)) return /^\+1\d{10}$/.test(number) ? number : undefined;
      if (/^\+972/.test(number)) return /^\+972(5\d{8}|[1-46-9]\d{7,8})$/.test(number) ? number : undefined;
      return number;
    }
    if (/^05\d{8}$/.test(bare)) return '+972' + bare.slice(1);
    var american = /^1?((?!\d11)[2-9][0-8]\d[2-9]\d{6})$/.exec(bare);
    return american ? '+1' + american[1] : undefined;
  };

  /** Asks which institution the link is for; answers whether the page may go on. */
  var open = function () {
    return call('/join/open', JSON.stringify({ token: token })).then(function (a) {
      if (a.status !== 200 || typeof a.body.institutionName !== 'string') {
        failed(a, 'busy');
        return false;
      }
      institution = a.body.institutionName;
      each('[data-join-institution]', function (n) {
        n.textContent = institution;
      });
      return true;
    });
  };

  var sendCode = function (to, again) {
    return call('/join/code', JSON.stringify({ token: token, phone: to, locale: lang })).then(function (a) {
      if (a.status === 422) {
        show('phone');
        if (a.body.reason === 'phone_unsupported') return say('unsupported');
        return wrong(['phone']);
      }
      if (a.status !== 201 || typeof a.body.otpId !== 'string') return failed(a, 'busy-code');
      phone = to;
      otpId = a.body.otpId;
      empty(['code']);
      each('[data-join-phone]', function (n) {
        n.textContent = phone;
      });
      if (again) each('[data-join-sent]', function (n) {
        n.textContent = n.getAttribute('data-text');
      });
      return show('code');
    });
  };

  var submitPhone = function () {
    var to = toE164(get(lang, 'phone'));
    if (!to) return wrong(['phone']);
    // The number as it was read, in full, for the visitor to see.
    put('en', 'phone', to);
    put('he', 'phone', to);
    // The link did not open when the page did: it opens first, so that a code is spent on a live link and the name is there.
    return (institution === undefined ? open() : Promise.resolve(true)).then(function (opened) {
      return opened ? sendCode(to) : undefined;
    });
  };

  var submitCode = function () {
    var code = get(lang, 'code').replace(/\D/g, '');
    if (code.length !== 6) return wrong(['code']);
    return call('/join/code/verify', JSON.stringify({ token: token, otpId: otpId, code: code })).then(function (a) {
      if (a.status === 200 && a.body.verified === true && typeof a.body.session === 'string') {
        session = a.body.session;
        otpId = undefined;
        empty(['code']);
        return show('details');
      }
      if (a.status === 422 || (a.status === 200 && a.body.verified === false && a.body.attemptsLeft > 0)) return wrong(['code']);
      // 401 is a code that is too old or not known.
      if (a.status === 401 || (a.status === 200 && a.body.verified === false)) return say('spent');
      return failed(a, 'busy-verify');
    });
  };

  /** What was typed, less the characters nobody sees (a pasted direction mark), which the API refuses. */
  var typed = function (name) {
    return get(lang, name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
  };
  /** A date of birth the API would read. Not one of this year: an iPhone writes today's date in the field when its picker is only opened. */
  var isBirthDate = function (value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '1900-01-01' && Number(value.slice(0, 4)) < new Date().getFullYear();
  };
  var submitDetails = function () {
    var bad = DETAILS.filter(function (name) {
      var value = typed(name);
      if (name === 'email') return !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value);
      return name === 'dateOfBirth' ? !isBirthDate(value) : !value;
    });
    return bad.length ? wrong(bad) : show('partner');
  };

  var submitAll = function () {
    var body = unsure;
    if (!body) {
      var all = { token: token, session: session };
      DETAILS.forEach(function (name) {
        all[name] = typed(name);
      });
      all.noticeVersion = inLang(lang, '[data-notice]')[0].getAttribute('data-notice');
      body = JSON.stringify(all);
    }
    return call('/join/submit', body).then(function (a) {
      if (a.status === 200) return finish('done');
      // No answer, or an error on the way: the details may be in. A 401 or a 422 says that the link is still open, so they are not.
      if (a.status === 0 || a.status >= 500) unsure = body;
      if (a.status === 401 || a.status === 422) unsure = undefined;
      if (a.status === 401) {
        session = undefined;
        show('phone');
        return say('ended');
      }
      // `adult_required` is the name an API from before T-2291 gives it: the site and the API are deployed apart.
      if (a.status === 422 && (a.body.reason === 'under_minimum_age' || a.body.reason === 'adult_required')) {
        session = undefined; // the API has ended it
        empty(DETAILS);
        show('phone');
        return say('minimum-age');
      }
      if (a.status === 422 && DETAILS.indexOf(a.body.field) !== -1) {
        show('details');
        return wrong([a.body.field]);
      }
      return failed(a, 'busy');
    });
  };

  var SUBMIT = { phone: submitPhone, code: submitCode, details: submitDetails, partner: submitAll };
  each('form', function (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      run(SUBMIT[step]);
    });
  });
  each('[data-join-act]', function (button) {
    button.addEventListener('click', function () {
      run(function () {
        return button.getAttribute('data-join-act') === 'resend' ? sendCode(phone, true) : show('phone');
      });
    });
  });
  // The header's language links load the page again, and the token is no longer in the address: the language changes in place instead.
  Array.prototype.forEach.call(document.querySelectorAll('nav a[hreflang]'), function (link) {
    link.addEventListener('click', function (e) {
      e.preventDefault();
      setLang(link.getAttribute('hreflang'));
      history.replaceState(null, '', window.location.pathname + '?lang=' + lang);
    });
  });
  // A link pasted over this page changes only the fragment, and the browser loads nothing: load it.
  window.addEventListener('hashchange', function () {
    if (TOKEN.test(window.location.hash)) window.location.reload();
  });

  var chosen = document.documentElement.getAttribute('data-lang'); // lang.js, from ?lang=
  setLang(chosen || (/^(?:he|iw)\b/i.test(navigator.language || '') ? 'he' : 'en'));
  var found = TOKEN.exec(window.location.hash);
  if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
  if (!found) return finish('gone', 'reopen');
  token = found[1];
  reveal(true);
  run(function () {
    return open().then(function () {
      // Busy or offline: the phone step shows with the message, and its button tries the link again.
      if (token) show('phone');
    });
  });
})();
