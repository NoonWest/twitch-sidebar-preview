// ==UserScript==
// @name         Twitch: превью стрима в левой панели
// @namespace    local
// @version      2.2
// @description  При наведении на live-канал в левой панели показывает превью стрима под подсказкой Twitch (не перекрывая её текст и участников группового стрима)
// @match        https://www.twitch.tv/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const W = 354;            // ширина превью (16:9)
  const H = 199;            // высота превью
  const GAP = 8;            // зазор от подсказки/панели до превью
  const MARGIN = 8;         // минимальный отступ от краёв окна
  const SHOW_DELAY = 150;   // задержка перед показом, мс

  // ---------------------------------------------------------------------------
  // Элемент превью
  // ---------------------------------------------------------------------------
  const box = document.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  Object.assign(box.style, {
    position: 'fixed',
    left: '0',
    top: '0',
    zIndex: '99999',
    display: 'none',
    width: W + 'px',
    height: H + 'px',
    boxSizing: 'border-box',
    background: '#18181b',
    border: '1px solid #2f2f35',
    borderRadius: '4px',
    overflow: 'hidden',
    pointerEvents: 'none',
    boxShadow: '0 4px 16px rgba(0,0,0,.6)',
    willChange: 'transform'
  });

  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  Object.assign(img.style, {
    width: '100%',
    height: '100%',
    display: 'block',
    objectFit: 'cover'
  });
  box.appendChild(img);
  document.body.appendChild(box);

  // ---------------------------------------------------------------------------
  // Селекторы Twitch
  // ---------------------------------------------------------------------------
  // Родная подсказка канала в левой панели (обычный и групповой стрим).
  const TOOLTIP_BODY_SEL = [
    '.online-side-nav-channel-tooltip__body',
    '.side-nav-guest-star-tooltip__body',
    '[class*="side-nav"][class*="tooltip__body"]'
  ].join(',');

  // Признаки live-канала (разные версии разметки Twitch).
  const LIVE_SEL = [
    '[data-a-target="side-nav-live-status"]',
    '.side-nav-card__live-status',
    '[data-a-target="side-nav-live-indicator"]'
  ].join(',');

  // Признаки offline-канала.
  const OFFLINE_SEL = [
    '.side-nav-card__offline-status',
    '[data-a-target="side-nav-offline-status"]',
    '[data-a-target*="offline"]'
  ].join(',');

  const OFFLINE_RE = /(не в сети|не в эфире|офлайн|оффлайн|offline|not live|isn't live|is not live|hors ligne|desconectado|오프라인|离线|離線)/i;

  const CHANNEL_LINK_SEL = [
    'a.side-nav-card',
    'a.side-nav-card__link',
    'a[aria-haspopup="dialog"]'
  ].join(',');

  // ---------------------------------------------------------------------------
  // Состояние
  // ---------------------------------------------------------------------------
  let hoveredLink = null;   // канал, для которого запланировано/показано превью
  let previewLogin = null;  // логин, для которого уже загружена картинка
  let showTimer = 0;
  let rafId = 0;
  let shown = false;

  const clamp = (v, min, max) => Math.min(Math.max(v, min), Math.max(min, max));

  // ---------------------------------------------------------------------------
  // Вспомогательные функции
  // ---------------------------------------------------------------------------
  function getLogin(link) {
    const m = (link.getAttribute('href') || '').match(/^\/([^/?#]+)/);
    return m ? m[1].toLowerCase() : null;
  }

  function getSideNav(link) {
    return link.closest('#side-nav') || link.closest('nav[aria-label]');
  }

  function getChannelLink(target) {
    if (!target || typeof target.closest !== 'function') return null;
    const a = target.closest('a[href]');
    if (!a) return null;

    const nav = a.closest('#side-nav') || a.closest('nav[aria-label]');
    if (!nav) return null;

    // Ссылка должна быть карточкой канала, а не пунктом меню.
    if (!a.matches(CHANNEL_LINK_SEL) &&
        !a.querySelector('.side-nav-card__avatar, img[class*="avatar"]')) {
      return null;
    }

    return getLogin(a) ? a : null;
  }

  function isOffline(link) {
    if (link.matches(OFFLINE_SEL) || link.querySelector(OFFLINE_SEL)) return true;

    // innerText учитывает только видимый текст — надпись «Не в сети» / «Offline».
    const text = link.innerText || link.textContent || '';
    return OFFLINE_RE.test(text);
  }

  function isLive(link) {
    // Сначала отсекаем офлайн-каналы: у Twitch статус может присутствовать
    // в разметке и для offline-карточек.
    if (isOffline(link)) return false;

    const liveBadge = link.querySelector(LIVE_SEL);
    if (liveBadge) {
      if (OFFLINE_RE.test(liveBadge.textContent || '') ||
          OFFLINE_RE.test(liveBadge.getAttribute('aria-label') || '')) {
        return false;
      }
      return true;
    }

    // Раздел "Активные каналы" / "Live channels" и т.п.
    const group = link.closest('[role="group"]');
    const groupLabel = group && group.getAttribute('aria-label');
    if (groupLabel && /(активн|прямые трансляции|live channels|^live|en direct|ao vivo|en vivo|라이브|直播)/i.test(groupLabel)) {
      return true;
    }

    // В свёрнутой панели показываются только активные каналы.
    const nav = getSideNav(link);
    const navRect = nav && nav.getBoundingClientRect();
    if (navRect && navRect.width < 100 && link.querySelector('img')) return true;

    // Запасной вариант по видимому тексту (для старых/локализованных версий).
    const text = (link.innerText || '').toLowerCase();
    return /(прямая трансляция|в эфире|is live|live now|streaming now)/.test(text);
  }

  function hasVisibleBackground(cs) {
    const bg = cs.backgroundColor;
    const hasBg = bg && bg !== 'transparent' &&
      !/^rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0(\.0+)?\s*\)$/.test(bg);
    return hasBg || (cs.backgroundImage && cs.backgroundImage !== 'none');
  }

  /**
   * Popper-обёртка Twitch шире самой подсказки: слева у неё 8px прозрачного
   * отступа под стрелку. Поэтому для выравнивания берём видимую подложку
   * подсказки (ближайший родитель с фоном), а не весь popper.
   */
  function getTooltipVisualRect(body, popper) {
    let el = body;
    while (el) {
      if (hasVisibleBackground(getComputedStyle(el))) {
        const r = el.getBoundingClientRect();
        if (r.width > 20 && r.height > 20) return r;
      }
      if (el === popper) break;
      el = el.parentElement;
    }
    return popper.getBoundingClientRect();
  }

  function isGroupTooltip(body) {
    if (body.matches('.side-nav-guest-star-tooltip__body, [class*="guest-star"]')) return true;
    const text = (body.textContent || '').toLowerCase();
    return /(вместе с:|в прямом эфире вместе|streaming with|live with|co-stream)/.test(text);
  }

  /**
   * Возвращает прямоугольник видимой подсказки канала и признак группового стрима.
   * У групповых стримов подсказка выше: в ней перечислены со-стримеры,
   * поэтому берём её полную высоту, а не фиксированный отступ.
   */
  function findChannelTooltip(link, navRect) {
    let best = null;

    for (const body of document.querySelectorAll(TOOLTIP_BODY_SEL)) {
      const dialog = body.closest('[role="dialog"]') || body;
      const popper = dialog.querySelector('[data-popper-placement]') || dialog;

      if (popper.getAttribute('data-popper-reference-hidden') === 'true') continue;

      const r = getTooltipVisualRect(body, popper);
      if (r.width < 80 || r.height < 24) continue;
      if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;

      // Если в DOM на секунду оказалось две подсказки, выбираем ближайшую к каналу.
      let score = 0;
      if (link) {
        const lr = link.getBoundingClientRect();
        score = Math.abs(r.top - lr.top) + Math.max(0, r.left - (navRect ? navRect.right : 0));
      }

      if (!best || score < best.score) {
        best = { rect: r, isGroup: isGroupTooltip(body), score };
      }
    }

    return best;
  }

  function visibleArea(rect) {
    const w = Math.min(rect.right, innerWidth) - Math.max(rect.left, 0);
    const h = Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0);
    return Math.max(0, w) * Math.max(0, h);
  }

  function rectAt(x, y) {
    return { left: x, top: y, right: x + W, bottom: y + H };
  }

  function fitsViewport(r) {
    return r.left >= MARGIN && r.top >= MARGIN &&
           r.right <= innerWidth - MARGIN && r.bottom <= innerHeight - MARGIN;
  }

  // ---------------------------------------------------------------------------
  // Позиционирование
  // ---------------------------------------------------------------------------
  function computePosition(link) {
    const vw = innerWidth;
    const vh = innerHeight;
    const linkRect = link.getBoundingClientRect();
    const nav = getSideNav(link);
    const navRect = nav ? nav.getBoundingClientRect() : linkRect;
    const maxX = Math.max(MARGIN, vw - W - MARGIN);
    const maxY = Math.max(MARGIN, vh - H - MARGIN);

    const tipInfo = findChannelTooltip(link, navRect);

    if (tipInfo) {
      const tip = tipInfo.rect;
      // Левая граница превью: ровно под видимой подсказкой и с зазором от панели.
      const alignX = clamp(Math.max(tip.left, navRect.right + GAP), MARGIN, maxX);

      const below = { x: alignX, y: tip.bottom + GAP };
      const above = { x: alignX, y: tip.top - GAP - H };
      const right = { x: tip.right + GAP, y: clamp(tip.top, MARGIN, maxY) };

      // Групповой стрим — превью справа от высокой подсказки.
      // Обычный стрим — только снизу, а если не помещается, то сверху.
      // Справа обычное превью не показываем.
      const candidates = tipInfo.isGroup
        ? [right, below, above]
        : [below, above];

      for (const c of candidates) {
        if (fitsViewport(rectAt(c.x, c.y))) return c;
      }

      // Ни один вариант не помещается целиком — берём самый видимый.
      let best = candidates[0];
      let bestArea = -1;
      for (const c of candidates) {
        const area = visibleArea(rectAt(c.x, c.y));
        if (area > bestArea) {
          bestArea = area;
          best = c;
        }
      }
      return best;
    }

    // Родной подсказки нет — показываем справа от панели, на уровне канала.
    let x = Math.max(linkRect.right, navRect.right) + GAP;
    if (x + W > vw - MARGIN) x = maxX;
    const y = clamp(linkRect.top, MARGIN, maxY);
    return { x, y };
  }

  function position(link) {
    const p = computePosition(link);
    box.style.transform = `translate3d(${Math.round(p.x)}px, ${Math.round(p.y)}px, 0)`;
  }

  // ---------------------------------------------------------------------------
  // Показ / скрытие
  // ---------------------------------------------------------------------------
  function cancel() {
    if (showTimer) {
      clearTimeout(showTimer);
      showTimer = 0;
    }
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    hoveredLink = null;
    previewLogin = null;
    shown = false;
    box.style.display = 'none';
    img.removeAttribute('src');
  }

  function frame() {
    rafId = 0;
    if (!shown || !hoveredLink) return;

    if (!hoveredLink.isConnected || !isLive(hoveredLink)) {
      cancel();
      return;
    }

    // Если панель прокрутили и канал ушёл за пределы экрана — скрываем.
    const lr = hoveredLink.getBoundingClientRect();
    if (lr.bottom <= 0 || lr.top >= innerHeight) {
      cancel();
      return;
    }

    position(hoveredLink);
    rafId = requestAnimationFrame(frame);
  }

  function reveal(link) {
    if (link !== hoveredLink) return;

    const login = getLogin(link);
    if (!login || !isLive(link)) {
      cancel();
      return;
    }

    if (previewLogin !== login) {
      previewLogin = login;
      const t = Math.floor(Date.now() / 60000);
      img.src = `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-440x248.jpg?t=${t}`;
    }

    shown = true;
    position(link);            // ставим в нужное место до показа, без мигания
    box.style.display = 'block';

    if (!rafId) rafId = requestAnimationFrame(frame);
  }

  function activate(link) {
    if (link === hoveredLink) return;
    cancel();
    hoveredLink = link;
    showTimer = setTimeout(() => {
      showTimer = 0;
      reveal(link);
    }, SHOW_DELAY);
  }

  // ---------------------------------------------------------------------------
  // События
  // ---------------------------------------------------------------------------
  document.addEventListener('mouseover', (e) => {
    const link = getChannelLink(e.target);
    if (!link || link === hoveredLink) return;

    if (!isLive(link)) {
      cancel();
      return;
    }
    activate(link);
  });

  document.addEventListener('mouseout', (e) => {
    const link = getChannelLink(e.target);
    if (!link || link !== hoveredLink) return;

    // Курсор перешёл на дочерний элемент того же канала — не скрываем.
    if (e.relatedTarget && link.contains(e.relatedTarget)) return;

    cancel();
  });

  document.documentElement.addEventListener('mouseleave', cancel);
  window.addEventListener('blur', cancel);
})();
