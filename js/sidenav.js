/* 左侧导航的高亮
 *
 * 只做一件事：告诉用户「现在看的是哪一块」。页面本身是长滚动，六个区块一路排下来，
 * 没有高亮的话这列目录就只是个跳转按钮，滚到一半会忘了自己在第几屏。
 *
 * 判定用「区块顶边越过视口上方判定线」的方式，不用 IntersectionObserver：
 * 这里要的是「最后一块已经越线的」，而 IO 给的是「哪几块和视口有交集」，
 * 遇到两个卡片同时可见（宽屏下卡片并排）还得再比较一次位置，反而绕。
 *
 * 隐藏时（窄屏 ≤1100px，CSS 把 .sidenav 藏了）脚本照样跑，开销可以忽略；
 * 不去读 CSS 的 display 来决定是否绑定，免得窗口一缩放就得上上下下重新挂监听。
 */
(function () {
  var nav = document.querySelector('.sidenav');
  if (!nav) return;

  var links = Array.prototype.slice.call(nav.querySelectorAll('.sidenav-list a'));
  var items = [];
  links.forEach(function (a) {
    var id = a.getAttribute('data-target') || (a.getAttribute('href') || '').replace(/^#/, '');
    var el = id ? document.getElementById(id) : null;
    if (el) items.push({ a: a, el: el });
  });
  if (!items.length) return;

  /* 判定线：视口顶往下 120px。放这么低是因为卡片本身有内边距，
   * 区块顶边刚进视口时标题还没进视线，早一格切换会显得「跳字」。 */
  var LINE = 120;
  var current = null;

  /* 老 WebView / 部分内嵌浏览器没有 rAF，退化成 setTimeout。撑不住就每帧一次，不值当卡住 */
  var raf = window.requestAnimationFrame
    ? function (cb) { window.requestAnimationFrame(cb); }
    : function (cb) { setTimeout(cb, 16); };

  function activate(item) {
    if (current === item) return;
    if (current) {
      current.a.classList.remove('on');
      current.a.removeAttribute('aria-current');
    }
    current = item;
    if (item) {
      item.a.classList.add('on');
      item.a.setAttribute('aria-current', 'true');
    }
  }

  var ticking = false;
  function update() {
    ticking = false;

    var pick = items[0];
    for (var i = 0; i < items.length; i++) {
      /* 区块顶边还在判定线下方 → 后面的都还没到，停在这里 */
      if (items[i].el.getBoundingClientRect().top - LINE > 0) break;
      pick = items[i];
    }

    /* 滚到底时最后一块往往顶不到判定线（内容不够长），否则高亮会卡在倒数第二块。
     * 前提是页面真的能滚：内容比视口还短时，视口顶和底同时成立，会把高亮强行摁在最后一项，
     * 可那时用户根本没滚过，六个区块全在眼前，点亮最后一项纯属误导。 */
    var doc = document.documentElement;
    if (doc.scrollHeight > window.innerHeight + 4 &&
        window.pageYOffset + window.innerHeight >= doc.scrollHeight - 4) {
      pick = items[items.length - 1];
    }

    activate(pick);
  }

  function request() {
    if (ticking) return;
    ticking = true;
    raf(update);
  }

  window.addEventListener('scroll', request, { passive: true });
  window.addEventListener('resize', request);

  links.forEach(function (a) {
    a.addEventListener('click', function (e) {
      var item = null;
      for (var i = 0; i < items.length; i++) if (items[i].a === a) item = items[i];
      if (!item) return;

      /* 自己接管滚动：让 URL 跟着变，同时不触发浏览器的「跳到锚点」把地址栏顶掉。
       * 平滑滚动交给 CSS 的 scroll-behavior，这里不再传 behavior，免得和它打架。 */
      e.preventDefault();
      if (item.el.scrollIntoView) item.el.scrollIntoView();
      else window.scrollTo(0, item.el.offsetTop);
      if (history.replaceState) history.replaceState(null, '', '#' + item.el.id);
      activate(item);
    });
  });

  /* 带 #card-xxx 直接打开页面时，先按锚点定位，再校正一次高亮 */
  update();
})();
