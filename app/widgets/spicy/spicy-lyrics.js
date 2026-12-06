/*
 * Lyrics renderer ported from Spicy Lyrics (https://github.com/Spikerko/spicy-lyrics):
 *   src/utils/Lyrics/Applyer/Synced/Syllable.ts, Line.ts, Static.ts, Utils/Emphasize.ts,
 *   src/utils/Lyrics/Animator/Lyrics/LyricsAnimator.ts, Animator/Shared.ts,
 *   src/utils/ScrollIntoView/Center.ts — the "Spring" (default) renderer.
 * Copyright (C) Spikerko and contributors. Licensed under the GNU AGPL-3.0.
 * Spring physics: port of Fraktality/spr (MIT), via spicy-lyrics/src/modules/Spring.ts.
 * Adapted to run as a standalone page outside Spotify (no Spicetify, no virtualizer).
 */
(function () {
  "use strict";

  // ------------------------------------------------------------ Spring (spr)
  class Spring {
    constructor(startPosition, frequency, dampingRatio, goal) {
      this.d = dampingRatio; this.f = frequency; this.g = goal ?? startPosition; this.p = startPosition; this.v = 0;
    }
    Step(dt) {
      const d = this.d, f = this.f * 2 * Math.PI, g = this.g;
      let p = this.p, v = this.v;
      if (d === 1) {
        const q = Math.exp(-f * dt), w = dt * q;
        const c0 = q + w * f, c2 = q - w * f, c3 = w * f * f, o = p - g;
        p = o * c0 + v * w + g; v = v * c2 - o * c3;
      } else if (d < 1) {
        const q = Math.exp(-d * f * dt), c = Math.sqrt(1 - d * d);
        const i = Math.cos(dt * f * c), j = Math.sin(dt * f * c);
        let z, y;
        if (c > 1e-5) z = j / c; else { const a = dt * f; z = a + ((a * a) * (c * c) * (c * c) / 20 - c * c) * (a * a * a) / 6; }
        if (f * c > 1e-5) y = j / (f * c); else { const b = f * c; y = dt + ((dt * dt) * (b * b) * (b * b) / 20 - b * b) * (dt * dt * dt) / 6; }
        const o = p - g;
        p = (o * (i + z * d) + v * y) * q + g; v = (v * (i - z * d) - o * (z * f)) * q;
      } else {
        const c = Math.sqrt(d * d - 1), r1 = -f * (d + c), r2 = -f * (d - c);
        const ec1 = Math.exp(r1 * dt), ec2 = Math.exp(r2 * dt), o = p - g;
        const co2 = (v - o * r1) / (2 * f * c), co1 = ec1 * (o - co2);
        p = co1 + co2 * ec2 + g; v = co1 * r1 + co2 * ec2 * r2;
      }
      this.p = p; this.v = v;
      return p;
    }
    CanSleep() {
      if (this.v * this.v > 1e-4) return false;
      const o = this.p - this.g;
      return o * o <= (1 / 3840) ** 2;
    }
    SetGoal(goal, replacePosition) { this.g = goal; if (replacePosition) { this.p = goal; this.v = 0; } }
  }

  // ------------------------------------------------------------ natural cubic spline (cubic-spline npm)
  class Spline {
    constructor(xs, ys) { this.xs = xs; this.ys = ys; this.ks = this.naturalKs(); }
    naturalKs() {
      const xs = this.xs, ys = this.ys, n = xs.length - 1;
      const A = Array.from({ length: n + 1 }, () => new Array(n + 2).fill(0));
      for (let i = 1; i < n; i++) {
        A[i][i - 1] = 1 / (xs[i] - xs[i - 1]);
        A[i][i] = 2 * (1 / (xs[i] - xs[i - 1]) + 1 / (xs[i + 1] - xs[i]));
        A[i][i + 1] = 1 / (xs[i + 1] - xs[i]);
        A[i][n + 1] = 3 * ((ys[i] - ys[i - 1]) / ((xs[i] - xs[i - 1]) ** 2) + (ys[i + 1] - ys[i]) / ((xs[i + 1] - xs[i]) ** 2));
      }
      A[0][0] = 2 / (xs[1] - xs[0]); A[0][1] = 1 / (xs[1] - xs[0]);
      A[0][n + 1] = 3 * (ys[1] - ys[0]) / ((xs[1] - xs[0]) ** 2);
      A[n][n - 1] = 1 / (xs[n] - xs[n - 1]); A[n][n] = 2 / (xs[n] - xs[n - 1]);
      A[n][n + 1] = 3 * (ys[n] - ys[n - 1]) / ((xs[n] - xs[n - 1]) ** 2);
      // gaussian elimination with partial pivoting
      const m = n + 1;
      for (let k = 0; k < m; k++) {
        let iMax = k;
        for (let i = k + 1; i < m; i++) if (Math.abs(A[i][k]) > Math.abs(A[iMax][k])) iMax = i;
        [A[k], A[iMax]] = [A[iMax], A[k]];
        for (let i = k + 1; i < m; i++) {
          const c = A[i][k] / A[k][k];
          for (let j = k; j < m + 1; j++) A[i][j] -= c * A[k][j];
        }
      }
      const ks = new Array(m).fill(0);
      for (let i = m - 1; i >= 0; i--) {
        let s = A[i][m];
        for (let j = i + 1; j < m; j++) s -= A[i][j] * ks[j];
        ks[i] = s / A[i][i];
      }
      return ks;
    }
    indexBefore(target) {
      const xs = this.xs;
      let low = 0, high = xs.length, mid = 0;
      while (low < high) {
        mid = Math.floor((low + high) / 2);
        if (xs[mid] < target && mid !== low) low = mid;
        else if (xs[mid] >= target && mid !== high) high = mid;
        else high = low;
      }
      return low === xs.length - 1 ? xs.length - 1 : low + 1;
    }
    at(x) {
      const xs = this.xs, ys = this.ys, ks = this.ks, i = this.indexBefore(x);
      const t = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
      const a = ks[i - 1] * (xs[i] - xs[i - 1]) - (ys[i] - ys[i - 1]);
      const b = -ks[i] * (xs[i] - xs[i - 1]) + (ys[i] - ys[i - 1]);
      return (1 - t) * ys[i - 1] + t * ys[i] + t * (1 - t) * (a * (1 - t) + b * t);
    }
  }
  const spline = (pts) => new Spline(pts.map((p) => p[0]), pts.map((p) => p[1]));
  const easeSinOut = (t) => Math.sin((t * Math.PI) / 2);

  // ------------------------------------------------------------ constants (Spring renderer)
  const IdleLyricsScale = 0.95, IdleEmphasisLyricsScale = 0.95, BlurMultiplier = 1.25;
  const LyricsBetweenShow = 3;                 // s: gaps this long get interlude dots
  const preHiddenDotLineMs = 500;
  const InterludeTimePadding = -(preHiddenDotLineMs + 50);
  const LetterMinDuration = 1000;              // ms: words held this long split into letters
  const EmphasisEndTrim = 250;                 // ms

  const ScaleSpline = spline([[0, 0.95], [0.7, 1.04], [1, 1]]);
  const LetterScaleSpline = spline([[0, 0.95], [0.7, 1.175], [1, 1]]);
  const YOffsetSpline = spline([[0, 1 / 100], [0.9, -(1 / 60)], [1, 0]]);
  const LetterYOffsetSpline = spline([[0, 1 / 100], [0.9, -(1 / 56)], [1, 0]]);
  const GlowSpline = spline([[0, 0], [0.15, 1], [0.6, 1], [1, 0]]);
  const DotScaleSpline = spline([[0, 0.75], [0.7, 1.05], [1, 1]]);
  const DotYOffsetSpline = spline([[0, 0], [0.9, -0.12], [1, 0]]);
  const DotGlowSpline = spline([[0, 0], [0.6, 1], [1, 1]]);
  const DotOpacitySpline = spline([[0, 0.35], [0.6, 1], [1, 1]]);
  const LineGlowSpline = spline([[0, 0], [0.5, 1], [1, 0]]);

  const YOffsetFrequency = 1.45, SpringYOffsetDamping = 0.52, SpringLetterYOffsetDamping = 0.75;
  const ScaleDamping = 0.64, ScaleFrequency = 0.88, SpringLetterScaleDamping = 0.8;
  const GlowDamping = 0.56, GlowFrequency = 1.18;

  const createWordSprings = () => ({
    Scale: new Spring(ScaleSpline.at(0), ScaleFrequency, ScaleDamping),
    YOffset: new Spring(YOffsetSpline.at(0), YOffsetFrequency, SpringYOffsetDamping),
    Glow: new Spring(GlowSpline.at(0), GlowFrequency, GlowDamping),
  });
  const createLetterSprings = () => ({
    Scale: new Spring(LetterScaleSpline.at(0), ScaleFrequency, SpringLetterScaleDamping),
    YOffset: new Spring(LetterYOffsetSpline.at(0), YOffsetFrequency, SpringLetterYOffsetDamping),
    Glow: new Spring(GlowSpline.at(0), GlowFrequency, GlowDamping),
  });
  const createDotSprings = () => ({
    Scale: new Spring(DotScaleSpline.at(0), 0.7, 0.6),
    YOffset: new Spring(DotYOffsetSpline.at(0), 1.25, 0.4),
    Glow: new Spring(DotGlowSpline.at(0), 1, 0.5),
    Opacity: new Spring(DotOpacitySpline.at(0), 1, 0.5),
  });
  const createLineSprings = () => ({ Glow: new Spring(LineGlowSpline.at(0), 1, 0.5) });
  const letterGlowOpacity = (glow) => glow * 80;
  const letterGlowBlur = (glow) => 4 + 8 * glow;

  // ------------------------------------------------------------ text helpers
  const ms = (s) => s * 1000;
  const stripZeroWidth = (t) => String(t || "").replace(/[​-‍﻿]/g, "");
  const hasText = (e) => stripZeroWidth(e && e.Text).trim() !== "";
  const isRtl = (t) => /[֐-ࣿיִ-﷿ﹰ-﻿]/.test(t || "");
  const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  const splitLetters = (text) => (segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : Array.from(text));
  const emptyGroup = (g) => !Array.isArray(g && g.Syllables) || !g.Syllables.some(hasText);
  const emptyLine = (l) => (l && (l.Lead !== undefined || l.Background !== undefined))
    ? emptyGroup(l.Lead) && !(Array.isArray(l.Background) && l.Background.some((b) => !emptyGroup(b)))
    : !hasText(l);
  const removeEmpty = (lines) => (Array.isArray(lines) ? lines.filter((l) => !emptyLine(l)) : []);

  const getElementState = (t, s, e) => (t < s ? "NotSung" : t >= e ? "Sung" : "Active");
  const getProgress = (t, s, e) => (t <= s ? 0 : t >= e ? 1 : (t - s) / (e - s));

  // ------------------------------------------------------------ renderer
  function create(root, opts = {}) {
    root.classList.add("SpicyLyrics");
    root.innerHTML = '<div class="LyricsContent"></div><div class="Notice hidden"></div>';
    const content = root.querySelector(".LyricsContent");
    const notice = root.querySelector(".Notice");
    let container = null;
    let type = "None";
    let lines = [];
    let blurringLastLine = null;
    let lastFrame = performance.now();
    let lastScrolledIndex = -1;
    let userScrollUntil = 0;
    const styleCache = new WeakMap();

    content.addEventListener("wheel", () => { userScrollUntil = performance.now() + 3500; }, { passive: true });

    function setStyle(el, prop, value, threshold, numeric) {
      let cache = styleCache.get(el);
      if (!cache) { cache = {}; styleCache.set(el, cache); }
      const prev = cache[prop];
      if (prev !== undefined) {
        if (numeric !== undefined && threshold !== undefined && typeof prev.n === "number") {
          if (Math.abs(prev.n - numeric) < threshold) return;
        } else if (prev.v === value) return;
      }
      cache[prop] = { v: value, n: numeric !== undefined ? numeric : parseFloat(value) };
      if (prop === "scale" || prop === "transform" || prop === "opacity") el.style[prop] = value;
      else el.style.setProperty(prop, value);
    }
    const setClass = (el, cls, on) => { if (el.classList.contains(cls) !== on) el.classList.toggle(cls, on); };

    function showNotice(text) {
      content.innerHTML = ""; container = null; lines = []; type = "None";
      notice.textContent = text; notice.classList.toggle("hidden", !text);
    }

    function newContainer(lyricsType) {
      content.innerHTML = "";
      notice.classList.add("hidden");
      container = document.createElement("div");
      container.className = "SpicyLyricsScrollContainer";
      container.setAttribute("data-lyrics-type", lyricsType);
      content.appendChild(container);
      lines = []; type = lyricsType; blurringLastLine = null; lastScrolledIndex = -1;
      content.classList.add("InstantScroll"); content.scrollTop = 0;
      setTimeout(() => content.classList.remove("InstantScroll"), 50);
    }

    const seekable = (el, timeMs) => {
      el.addEventListener("click", () => { if (opts.onSeek) opts.onSeek(timeMs); });
    };

    // Interlude dots between lines (start/end in ms).
    function addMusicalLine(startMs, endMs, opposite, leading) {
      const el = document.createElement("div");
      el.classList.add("line", "musical-line");
      if (opposite) el.classList.add("OppositeAligned");
      const total = endMs - startMs;
      const base = total / 3, pad = InterludeTimePadding / 3;
      const d1 = leading ? Math.max(0, base + pad) : Math.max(startMs, startMs + base + pad);
      const d2 = leading ? Math.max(d1, base * 2 + pad * 2) : Math.max(d1, startMs + base * 2 + pad * 2);
      const d3 = leading ? Math.max(d2, total + InterludeTimePadding) : Math.max(d2, startMs + total + InterludeTimePadding);
      const group = document.createElement("div");
      group.className = "dotGroup";
      const dots = [[startMs, d1], [d1, d2], [d2, d3]].map(([s, e]) => {
        const dot = document.createElement("span");
        dot.classList.add("word", "dot");
        dot.textContent = "•";
        group.appendChild(dot);
        return { HTMLElement: dot, StartTime: s, EndTime: e, TotalTime: e - s, Dot: true };
      });
      el.appendChild(group);
      container.appendChild(el);
      lines.push({ HTMLElement: el, StartTime: startMs, EndTime: endMs, TotalTime: total, DotLine: true, Syllables: { Lead: dots } });
    }

    // Word held long enough: one span per letter (Emphasize.ts, Spring timings).
    function emphasize(letters, wordEl, syl, isBg, target) {
      const start = ms(syl.StartTime), end = ms(syl.EndTime) - EmphasisEndTrim, total = end - start;
      const Letters = letters.map((letter, i) => {
        const el = document.createElement("span");
        el.textContent = letter;
        el.classList.add("letter", "Emphasis");
        if (letter.trim().length === 0) el.classList.add("SpaceLetter");
        if (i === letters.length - 1) el.classList.add("LastLetterInWord");
        el.style.setProperty("--gradient-position", "-20%");
        el.style.setProperty("--text-shadow-opacity", "0%");
        el.style.setProperty("--text-shadow-blur-radius", "4px");
        el.style.scale = String(IdleEmphasisLyricsScale);
        el.style.transform = "translateY(calc(var(--DefaultLyricsSize) * 0.02))";
        wordEl.appendChild(el);
        const s = start + (i * total) / letters.length, e = start + ((i + 1) * total) / letters.length;
        return { HTMLElement: el, StartTime: s, EndTime: e, TotalTime: e - s, Emphasis: true, BGLetter: isBg || undefined };
      });
      wordEl.classList.add("letterGroup");
      target.push({ HTMLElement: wordEl, StartTime: start, EndTime: end, TotalTime: total, LetterGroup: true, Letters, BGWord: isBg || undefined });
    }

    function buildSyllableRow(lineEl, syllables, isBg, target) {
      let group = null;
      const parts = syllables.filter(hasText);
      parts.forEach((syl, i, arr) => {
        const text = stripZeroWidth(syl.Text);
        const duration = ms(syl.EndTime) - ms(syl.StartTime);
        const partOfWord = !!syl.IsPartOfWord;
        if (isRtl(text)) lineEl.classList.add("rtl");
        const letters = duration >= LetterMinDuration ? splitLetters(text) : [];
        let wordEl;
        if (letters.length > 0 && duration >= LetterMinDuration && !isRtl(text)) {
          wordEl = document.createElement("div");
          emphasize(letters, wordEl, syl, isBg, target);
          wordEl.style.setProperty("--text-shadow-opacity", "0%");
          wordEl.style.setProperty("--text-shadow-blur-radius", "4px");
          wordEl.style.scale = String(IdleEmphasisLyricsScale);
          wordEl.style.transform = `translateY(calc(var(${isBg ? "--font-size" : "--DefaultLyricsSize"}) * 0.02))`;
        } else {
          wordEl = document.createElement("span");
          wordEl.textContent = text;
          wordEl.style.setProperty("--gradient-position", isBg ? "0%" : "-20%");
          wordEl.style.setProperty("--text-shadow-opacity", "0%");
          wordEl.style.setProperty("--text-shadow-blur-radius", "4px");
          wordEl.style.scale = String(IdleLyricsScale);
          wordEl.style.transform = `translateY(calc(var(${isBg ? "--font-size" : "--DefaultLyricsSize"}) * 0.01))`;
          if (isBg) wordEl.classList.add("bg-word");
          wordEl.classList.add("word");
          target.push({ HTMLElement: wordEl, StartTime: ms(syl.StartTime), EndTime: ms(syl.EndTime), TotalTime: duration, BGWord: isBg || undefined });
        }
        if (i === arr.length - 1) wordEl.classList.add("LastWordInLine");
        else if (partOfWord) wordEl.classList.add("PartOfWord");

        const prevPart = i > 0 && !!arr[i - 1].IsPartOfWord;
        if (partOfWord || (prevPart && group)) {
          if (!group) { group = document.createElement("span"); group.className = "word-group"; lineEl.appendChild(group); }
          group.appendChild(wordEl);
          if (!partOfWord && prevPart) group = null;
        } else {
          group = null;
          lineEl.appendChild(wordEl);
        }
      });
    }

    function applySyllable(data) {
      newContainer("Syllable");
      const rows = removeEmpty(data.Content);
      const startTime = data.StartTime ?? (rows[0] ? rows[0].Lead.StartTime : 0);
      if (startTime >= LyricsBetweenShow) addMusicalLine(0, ms(startTime), rows[0] && rows[0].OppositeAligned, true);
      rows.forEach((row, index, arr) => {
        const lineEl = document.createElement("div");
        lineEl.classList.add("line");
        if (row.OppositeAligned) lineEl.classList.add("OppositeAligned");
        const words = [];
        lines.push({ HTMLElement: lineEl, StartTime: ms(row.Lead.StartTime), EndTime: ms(row.Lead.EndTime),
                     TotalTime: ms(row.Lead.EndTime) - ms(row.Lead.StartTime), Syllables: { Lead: words } });
        container.appendChild(lineEl);
        seekable(lineEl, ms(row.Lead.StartTime));
        buildSyllableRow(lineEl, row.Lead.Syllables, false, words);

        (row.Background || []).filter((bg) => !emptyGroup(bg)).forEach((bg) => {
          const bgEl = document.createElement("div");
          bgEl.classList.add("line", "bg-line");
          if (row.OppositeAligned) bgEl.classList.add("OppositeAligned");
          const bgWords = [];
          lines.push({ HTMLElement: bgEl, StartTime: ms(bg.StartTime), EndTime: ms(bg.EndTime),
                       TotalTime: ms(bg.EndTime) - ms(bg.StartTime), BGLine: true, Syllables: { Lead: bgWords } });
          container.appendChild(bgEl);
          seekable(bgEl, ms(bg.StartTime));
          buildSyllableRow(bgEl, bg.Syllables, true, bgWords);
        });

        const next = arr[index + 1];
        if (next && next.Lead.StartTime - row.Lead.EndTime >= LyricsBetweenShow) {
          addMusicalLine(ms(row.Lead.EndTime), ms(next.Lead.StartTime), next.OppositeAligned, false);
        }
      });
      addCredits(data);
    }

    function applyLine(data) {
      newContainer("Line");
      const rows = removeEmpty(data.Content);
      const startTime = data.StartTime ?? (rows[0] ? rows[0].StartTime : 0);
      if (startTime >= LyricsBetweenShow) addMusicalLine(0, ms(startTime), rows[0] && rows[0].OppositeAligned, true);
      rows.forEach((row, index, arr) => {
        const lineEl = document.createElement("div");
        lineEl.textContent = stripZeroWidth(row.Text);
        lineEl.classList.add("line");
        if (isRtl(row.Text)) lineEl.classList.add("rtl");
        if (row.OppositeAligned) lineEl.classList.add("OppositeAligned");
        lines.push({ HTMLElement: lineEl, StartTime: ms(row.StartTime), EndTime: ms(row.EndTime), TotalTime: ms(row.EndTime) - ms(row.StartTime) });
        container.appendChild(lineEl);
        seekable(lineEl, ms(row.StartTime));
        const next = arr[index + 1];
        if (next && next.StartTime - row.EndTime >= LyricsBetweenShow) {
          addMusicalLine(ms(row.EndTime), ms(next.StartTime), next.OppositeAligned, false);
        }
      });
      addCredits(data);
    }

    function applyStatic(data) {
      newContainer("Static");
      removeEmpty(data.Lines).forEach((row) => {
        const lineEl = document.createElement("div");
        lineEl.textContent = stripZeroWidth(row.Text);
        lineEl.classList.add("line", "static");
        if (isRtl(row.Text)) lineEl.classList.add("rtl");
        container.appendChild(lineEl);
      });
      addCredits(data);
    }

    function addCredits(data) {
      const writers = Array.isArray(data.SongWriters) ? data.SongWriters.filter(Boolean) : [];
      if (!writers.length && !opts.sourceLabel) return;
      const info = document.createElement("div");
      info.className = "SongInfo";
      info.textContent = writers.length ? "Written by: " + writers.join(", ") : "";
      container.appendChild(info);
    }

    function setLyrics(data) {
      if (!data) return showNotice("No lyrics for this song");
      if (data.Type === "Syllable" && Array.isArray(data.Content)) applySyllable(data);
      else if (data.Type === "Line" && Array.isArray(data.Content)) applyLine(data);
      else if (data.Type === "Static" && Array.isArray(data.Lines)) applyStatic(data);
      else showNotice("No lyrics for this song");
    }

    // ------------------------------------------------------------ scrolling (ScrollIntoCenterViewCSS)
    function scrollToLine(el, instant) {
      if (performance.now() < userScrollUntil) return;
      const target = el.offsetTop - (content.clientHeight / 2 - el.clientHeight / 2) - 30;
      if (instant) content.classList.add("InstantScroll");
      content.scrollTop = target;
      if (instant) setTimeout(() => content.classList.remove("InstantScroll"), 50);
    }

    // ------------------------------------------------------------ animator (Spring renderer)
    function applyBlur(activeIndex, position) {
      const max = BlurMultiplier * 5 + BlurMultiplier * 0.465;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const state = getElementState(position, l.StartTime, l.EndTime);
        const distance = Math.abs(i - activeIndex);
        const blur = distance === 0 ? 0 : Math.min(BlurMultiplier * distance, max);
        setStyle(l.HTMLElement, "--BlurAmount", state === "Active" || distance === 0 ? "0px" : `${blur}px`, 0.25, state === "Active" || distance === 0 ? 0 : blur);
      }
    }

    function stepWord(word, dt, targets) {
      const s = word.AnimatorStore;
      s.Scale.SetGoal(targets.scale); s.YOffset.SetGoal(targets.y); s.Glow.SetGoal(targets.glow);
      const scale = s.Scale.Step(dt), y = s.YOffset.Step(dt), glow = s.Glow.Step(dt);
      setStyle(word.HTMLElement, "scale", `${scale}`, 0.001, scale);
      setStyle(word.HTMLElement, "transform", `translate3d(0, calc(var(--DefaultLyricsSize) * ${y}), 0)`, 0.0001, y);
      if (!word.LetterGroup) {
        setStyle(word.HTMLElement, "--gradient-position", `${targets.gradient}%`);
        setStyle(word.HTMLElement, "--text-shadow-blur-radius", `${4 + 2 * glow}px`, 0.5, 4 + 2 * glow);
        setStyle(word.HTMLElement, "--text-shadow-opacity", `${Math.min(glow * 35, 100)}%`, 1, Math.min(glow * 35, 100));
      }
      return s;
    }

    function stepLetter(letter, dt, scaleT, yT, glowT, gradient) {
      if (!letter.AnimatorStore) {
        letter.AnimatorStore = createLetterSprings();
        letter.AnimatorStore.Scale.SetGoal(LetterScaleSpline.at(0), true);
        letter.AnimatorStore.YOffset.SetGoal(LetterYOffsetSpline.at(0), true);
        letter.AnimatorStore.Glow.SetGoal(GlowSpline.at(0), true);
      }
      const s = letter.AnimatorStore;
      setStyle(letter.HTMLElement, "--gradient-position", `${gradient}%`);
      s.Scale.SetGoal(scaleT); s.YOffset.SetGoal(yT); s.Glow.SetGoal(glowT);
      const scale = s.Scale.Step(dt), y = s.YOffset.Step(dt), glow = s.Glow.Step(dt);
      setStyle(letter.HTMLElement, "transform", `translate3d(0, calc(var(--DefaultLyricsSize) * ${y * 2}), 0)`, 0.0001, y * 2);
      setStyle(letter.HTMLElement, "scale", `${scale}`, 0.001, scale);
      setStyle(letter.HTMLElement, "--text-shadow-blur-radius", `${letterGlowBlur(glow)}px`, 0.5, letterGlowBlur(glow));
      setStyle(letter.HTMLElement, "--text-shadow-opacity", `${letterGlowOpacity(glow)}%`, 1, letterGlowOpacity(glow));
    }

    function stepDot(dot, dt, state, pct) {
      if (!dot.AnimatorStore) {
        dot.AnimatorStore = createDotSprings();
        dot.AnimatorStore.Scale.SetGoal(DotScaleSpline.at(0), true);
        dot.AnimatorStore.YOffset.SetGoal(DotYOffsetSpline.at(0), true);
        dot.AnimatorStore.Glow.SetGoal(DotGlowSpline.at(0), true);
        dot.AnimatorStore.Opacity.SetGoal(DotOpacitySpline.at(0), true);
      }
      const p = state === "Active" ? pct : state === "NotSung" ? 0 : 1;
      const s = dot.AnimatorStore;
      s.Scale.SetGoal(DotScaleSpline.at(p)); s.YOffset.SetGoal(DotYOffsetSpline.at(p));
      s.Glow.SetGoal(DotGlowSpline.at(p)); s.Opacity.SetGoal(DotOpacitySpline.at(p));
      const scale = s.Scale.Step(dt), y = s.YOffset.Step(dt), glow = s.Glow.Step(dt), opacity = s.Opacity.Step(dt);
      setStyle(dot.HTMLElement, "transform", `translate3d(0, calc(var(--DefaultLyricsSize) * ${y}), 0)`, 0.0001, y);
      setStyle(dot.HTMLElement, "scale", `${scale}`, 0.001, scale);
      setStyle(dot.HTMLElement, "opacity", `${opacity}`, 0.001, opacity);
      setStyle(dot.HTMLElement, "--text-shadow-blur-radius", `${4 + 6 * glow}px`, 0.5, 4 + 6 * glow);
      setStyle(dot.HTMLElement, "--text-shadow-opacity", `${glow * 90}%`, 1, glow * 90);
    }

    function animateLineStates(position, onActive) {
      let firstActive = -1;
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const state = getElementState(position, line.StartTime, line.EndTime);
        if (line.AnimatedState !== state) { line.AnimatedState = state; line.Settled = false; }
        if (state === "Active") {
          if (firstActive === -1) firstActive = index;
          if (blurringLastLine !== index) { applyBlur(index, position); blurringLastLine = index; }
          setClass(line.HTMLElement, "Active", true);
          setClass(line.HTMLElement, "NotSung", false);
          setClass(line.HTMLElement, "Sung", false);
          if (line.DotLine) setClass(line.HTMLElement, "pre-hidden", position > line.EndTime - preHiddenDotLineMs);
          onActive(line, index, "Active");
        } else if (state === "NotSung") {
          setClass(line.HTMLElement, "NotSung", true);
          setClass(line.HTMLElement, "Sung", false);
          setClass(line.HTMLElement, "Active", false);
          if (line.DotLine) setClass(line.HTMLElement, "pre-hidden", true);
        } else {
          setClass(line.HTMLElement, "Sung", true);
          setClass(line.HTMLElement, "Active", false);
          setClass(line.HTMLElement, "NotSung", false);
          if (line.DotLine) setClass(line.HTMLElement, "pre-hidden", false);
          onActive(line, index, "Sung");
        }
      }
      return firstActive;
    }

    function animateSyllable(position, dt) {
      return animateLineStates(position, (line, index, lineState) => {
        const words = line.Syllables && line.Syllables.Lead;
        if (!words) return;
        if (lineState === "Sung") {
          // settle the line's words to their sung pose (checkNextLine)
          if (line.Settled) return;
          let settled = true;
          for (const word of words) {
            if (!word.AnimatorStore || word.Dot) continue;
            const s = stepWord(word, dt, { scale: ScaleSpline.at(1), y: YOffsetSpline.at(1), glow: GlowSpline.at(1), gradient: 100 });
            if (!s.Scale.CanSleep() || !s.YOffset.CanSleep() || !s.Glow.CanSleep()) settled = false;
          }
          line.Settled = settled;
          return;
        }
        for (const word of words) {
          const wordState = getElementState(position, word.StartTime, word.EndTime);
          const pct = getProgress(position, word.StartTime, word.EndTime);
          if (word.Dot) { stepDot(word, dt, wordState, pct); continue; }

          if (!word.AnimatorStore) {
            word.AnimatorStore = createWordSprings();
            word.AnimatorStore.Scale.SetGoal(ScaleSpline.at(0), true);
            word.AnimatorStore.YOffset.SetGoal(YOffsetSpline.at(0), true);
            word.AnimatorStore.Glow.SetGoal(GlowSpline.at(0), true);
          }
          const p = wordState === "Active" ? pct : wordState === "NotSung" ? 0 : 1;
          const gradient = wordState === "Active" ? -20 + 120 * pct : wordState === "NotSung" ? -20 : 100;
          stepWord(word, dt, { scale: ScaleSpline.at(p), y: YOffsetSpline.at(p), glow: GlowSpline.at(p), gradient });

          if (word.LetterGroup && word.Letters) {
            if (wordState === "Active") {
              let activeLetterIndex = -1, activeLetterPct = 0;
              for (let i = 0; i < word.Letters.length; i++) {
                const L = word.Letters[i];
                if (getElementState(position, L.StartTime, L.EndTime) === "Active") {
                  activeLetterIndex = i; activeLetterPct = getProgress(position, L.StartTime, L.EndTime); break;
                }
              }
              word.Letters.forEach((letter, k) => {
                const own = getProgress(position, letter.StartTime, letter.EndTime);
                const glow = Math.min(1, GlowSpline.at(getProgress(position, letter.StartTime, word.EndTime)));
                const ls = getElementState(position, letter.StartTime, letter.EndTime);
                const grad = ls === "NotSung" ? -20 : ls === "Sung" ? 100 : (k === activeLetterIndex ? -20 + 120 * easeSinOut(activeLetterPct) : -20);
                stepLetter(letter, dt, LetterScaleSpline.at(own), LetterYOffsetSpline.at(own), glow, grad);
              });
            } else if (wordState === "NotSung") {
              word.Letters.forEach((letter) => stepLetter(letter, dt, LetterScaleSpline.at(0), LetterYOffsetSpline.at(0), GlowSpline.at(0), -20));
            } else {
              word.Letters.forEach((letter) => stepLetter(letter, dt, LetterScaleSpline.at(1), LetterYOffsetSpline.at(1), GlowSpline.at(1), 100));
            }
          }
        }
      });
    }

    function animateLine(position, dt) {
      return animateLineStates(position, (line, index, lineState) => {
        if (lineState !== "Active") return;
        const pct = getProgress(position, line.StartTime, line.EndTime);
        if (line.DotLine) {
          for (const dot of line.Syllables.Lead) {
            stepDot(dot, dt, getElementState(position, dot.StartTime, dot.EndTime), getProgress(position, dot.StartTime, dot.EndTime));
          }
          return;
        }
        if (!line.AnimatorStore) { line.AnimatorStore = createLineSprings(); line.AnimatorStore.Glow.SetGoal(LineGlowSpline.at(0), true); }
        line.AnimatorStore.Glow.SetGoal(LineGlowSpline.at(pct));
        const glow = line.AnimatorStore.Glow.Step(dt);
        setStyle(line.HTMLElement, "--gradient-position", `${pct * 100}%`);
        setStyle(line.HTMLElement, "--text-shadow-blur-radius", `${4 + 8 * glow}px`, 0.5, 4 + 8 * glow);
        setStyle(line.HTMLElement, "--text-shadow-opacity", `${glow * 50}%`, 1, glow * 50);
      });
    }

    function animate(positionMs) {
      const now = performance.now();
      const dt = Math.max(0, (now - lastFrame) / 1000);
      lastFrame = now;
      if (!lines.length || type === "Static") return;
      const active = type === "Syllable" ? animateSyllable(positionMs, dt) : animateLine(positionMs, dt);
      // follow the song: centre the active line (or the next one during a gap)
      let target = active;
      if (target === -1) target = lines.findIndex((l) => l.StartTime > positionMs && !l.DotLine);
      if (target !== -1 && target !== lastScrolledIndex) {
        const jump = lastScrolledIndex === -1 || Math.abs(target - lastScrolledIndex) > 6;
        lastScrolledIndex = target;
        scrollToLine(lines[target].HTMLElement, jump);
      }
    }

    function resync() { lastScrolledIndex = -1; blurringLastLine = null; userScrollUntil = 0; }

    return { setLyrics, showNotice, animate, resync };
  }

  window.SpicyLyricsRenderer = { create };
})();
