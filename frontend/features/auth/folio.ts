export function mountFolio(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, initial: number) {
  const reduced = matchMedia("(prefers-reduced-motion:reduce)");
  const systemDark = matchMedia("(prefers-color-scheme:dark)");
  let w = 0,
    h = 0,
    small = false,
    paused = false,
    frame = 0,
    phase = 0,
    previous = 0,
    flip = 1,
    direction = 1,
    index = initial,
    aim = 0,
    drift = 0;
  let texture: CanvasPattern | null = null;
  const still = () => paused || reduced.matches;
  function resize() {
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    small = innerWidth <= 840;
    const scale = Math.min(2, devicePixelRatio);
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const tile = document.createElement("canvas");
    tile.width = tile.height = 180;
    const t = tile.getContext("2d")!,
      pixels = t.createImageData(180, 180);
    for (let k = 0; k < pixels.data.length; k += 4) {
      const v = Math.random() > 0.5 ? 255 : 0;
      pixels.data.set([v, v, v, Math.random() * 10], k);
    }
    t.putImageData(pixels, 0, 0);
    texture = ctx.createPattern(tile, "repeat");
    paint();
  }
  function wash(x: number, y: number, X: number, Y: number, colors: string[]) {
    const g = ctx.createLinearGradient(x, y, X, Y);
    colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
    return g;
  }
  function paint() {
    if (!w || !h) return;
    const theme = document.documentElement.dataset.theme;
    const dark = theme === "dark" || (theme !== "light" && systemDark.matches);
    const sky = dark ? ["#091528", "#172d58", "#4774be"] : ["#f8faff", "#dcecff", "#87bbff"];
    ctx.fillStyle = wash(0, 0, w * 0.42, h, sky);
    ctx.fillRect(0, 0, w, h);
    ctx.save();
    const x = small ? w * 0.7 : w * 0.48,
      y = small ? h * 0.91 : h * 0.835;
    ctx.translate(x, y);
    ctx.scale((small ? w * 0.46 : w * 0.56) / 500, (small ? h * 0.64 : h * 0.68) / 600);
    const breath = Math.sin(phase * 0.86) * 9 + drift * 17;
    // 远处散开的纸张轮廓逐渐收拢到书脊。
    for (const side of [-1, 1]) {
      ctx.save();
      ctx.scale(side, 1);
      const rise = side === 1 ? 1 : small ? 0.24 : 0.64;
      for (let n = 0; n < 19; n++) {
        const top = rise * (335 + n * 9 + breath);
        ctx.beginPath();
        ctx.moveTo(0, 8);
        ctx.bezierCurveTo(48, -top * 0.81, 370 + n * 8, -top * 0.52, 540, -top);
        ctx.strokeStyle = dark ? "#bedaff3d" : "#4476c337";
        ctx.lineWidth = 1.15;
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.fillStyle = dark ? "#071e59" : "#173eab";
    ctx.fillRect(-1100, 0, 2200, 450);
    // 每一页由书脊出发，折向外缘；翻起时保留同一条装订线。
    function leaf(side: number, n: number, lift = 0, span = 1, turning = false) {
      ctx.save();
      ctx.scale(side * span, 1);
      const v = n / 12,
        tip = side === 1 ? 395 : small ? 78 : 245;
      const height = tip - v * 205 + lift + breath * (1 - v) * side + Math.sin(phase + n * 0.42) * 4;
      const crest = (side === 1 ? 300 : small ? 120 : 256) - v * 245 + lift * 0.84 + breath * (1 - v);
      const edge = side === 1 ? 458 : small ? 800 : 494;
      const off = 100 * v;
      ctx.beginPath();
      ctx.moveTo(0, off);
      ctx.bezierCurveTo(96, -crest, edge * 0.68, -crest * 0.56, edge, -height);
      if (turning) {
        ctx.quadraticCurveTo(edge - 100, -height * 0.32, 0, 75);
      } else {
        ctx.lineTo(1250, -height - (small && side < 0 ? 0 : 100));
        ctx.lineTo(1250, 520);
        ctx.lineTo(0, 520);
      }
      ctx.closePath();
      const colors = [
        ["#7dabe5", "#edf8ff", "#ffffff"],
        ["#4678c7", "#b0d6ff", "#e4f7ff"],
        ["#3878cd", "#8cbcff", "#c2ecff"],
        ["#1946b6", "#649dff", "#b6f4ff"],
        ["#0f3daa", "#477efb", "#86cbff"],
        ["#123aa6", "#3976fa", "#6ca4ff"],
        ["#122e91", "#255bec", "#5e9cff"],
        ["#0b2c9c", "#2254e7", "#418dff"],
        ["#0c2881", "#174bdb", "#3277fe"],
        ["#0d236c", "#1543c7", "#2664ed"],
        ["#071d6b", "#1235b3", "#1c54dd"],
        ["#081e5c", "#132c97", "#164ad1"],
        ["#071450", "#0e2988", "#1544bf"],
      ];
      ctx.fillStyle = wash(0, 0, edge, -height, turning ? ["#557cc6", "#dff1ff", "#fff"] : colors[n]);
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = "rgba(232,250,255,.58)";
      ctx.stroke();
      ctx.clip();
      if (n === 0 || turning) {
        for (let k = 0; k < 11; k++) {
          ctx.beginPath();
          ctx.moveTo(32, 16 + k * 9);
          ctx.bezierCurveTo(
            117,
            -crest + 26 + k * 9,
            edge * 0.68,
            -crest * 0.56 + 35 + k * 9,
            edge,
            -height + 30 + k * 9,
          );
          ctx.strokeStyle = "#557fc141";
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
      }
      if (n === 12) {
        for (let k = 1; k <= 32; k++) {
          ctx.beginPath();
          ctx.moveTo(0, off + 6 * k);
          ctx.bezierCurveTo(96, -crest + 9 * k, edge * 0.68, -crest * 0.56 + 9 * k, edge, -height + 9 * k);
          ctx.strokeStyle = "#6595ff54";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    if (flip < 1) {
      const a = Math.PI * (0.5 - 0.5 * Math.cos(Math.PI * flip)),
        cos = Math.cos(a);
      leaf(
        direction * Math.sign(cos),
        0,
        Math.sin(a) * (small ? 100 : 184),
        Math.max(0.02, Math.abs(cos)),
        true,
      );
    }
    for (let n = 0; n <= 12; n++) {
      leaf(-1, n);
      leaf(1, n);
    }
    const tag = small ? 112 : 269;
    ctx.translate(tag, (small ? -132 : -201) - breath * 0.65);
    ctx.rotate(0.13 + 0.025 * Math.sin(phase) + 0.08 * Math.sin(Math.PI * flip) * direction);
    ctx.fillStyle = wash(0, 0, 0, 132, ["#d53722", "#ff764a", "#ff4728"]);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(35, -22);
    ctx.lineTo(35, 121);
    ctx.lineTo(17, 104);
    ctx.lineTo(0, 121);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    if (!texture) return;
    ctx.fillStyle = texture;
    ctx.fillRect(0, 0, w, h);
  }
  function loop(now: number) {
    frame = 0;
    if (still() || document.hidden) return;
    const elapsed = Math.min(60, now - previous);
    if (elapsed >= 1000 / (flip < 1 ? 55 : 26)) {
      previous = now;
      phase += elapsed * 0.001;
      drift += (aim - drift) * 0.12;
      flip = Math.min(1, flip + elapsed / 950);
      paint();
    }
    frame = requestAnimationFrame(loop);
  }
  function refresh() {
    cancelAnimationFrame(frame);
    if (still()) {
      flip = 1;
      drift = 0;
    }

    paint();
    if (!still() && !document.hidden) frame = requestAnimationFrame(loop);
  }
  const size = new ResizeObserver(resize);
  const theme = new MutationObserver(paint);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  size.observe(canvas);
  reduced.addEventListener("change", refresh);
  systemDark.addEventListener("change", paint);
  document.addEventListener("visibilitychange", refresh);
  canvas.onpointermove = (e) => {
    aim = (2 * e.offsetX) / w - 1;
  };
  canvas.onpointerleave = () => {
    aim = 0;
  };
  resize();
  refresh();
  return {
    pause(value: boolean) {
      paused = value;
      refresh();
    },
    turn(next: number) {
      if (index !== next && !still()) {
        direction = next > index ? 1 : -1;
        flip = 0;
      }
      index = next;
    },
    dispose() {
      cancelAnimationFrame(frame);
      size.disconnect();
      theme.disconnect();
      reduced.removeEventListener("change", refresh);
      systemDark.removeEventListener("change", paint);
      document.removeEventListener("visibilitychange", refresh);
      canvas.onpointermove = canvas.onpointerleave = null;
    },
  };
}
