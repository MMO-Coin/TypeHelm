// GitHub renders these as images. Keep all text and styling inside the SVG.
const themes = {
  dark: {
    bg: "#071322",
    sky: "#10304a",
    ink: "#f3f8ff",
    text: "#c4d3ea",
    sub: "#a6bcd5",
    track: "#1c3048",
    bar: "#819abb",
    tint: "#103338",
    mint: "#79f7d2",
    seal: "#173b50",
    accent: "#52e6be",
  },
  light: {
    bg: "#f4f8fd",
    sky: "#e0eef9",
    ink: "#081a30",
    text: "#243f5b",
    sub: "#405b76",
    track: "#dfe8f3",
    bar: "#819abc",
    tint: "#d5f5ed",
    mint: "#006755",
    seal: "#d1e6f5",
    accent: "#009a81",
  },
};
type Theme = keyof typeof themes;
type Row = { name: string; left: number; right: number };
type Series = { name: string; rows: Row[] };
type Measure = { title: string; unit: string; digits: number };
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
export const format = (v: number, m: Measure) => v.toLocaleString("en-US", { minimumFractionDigits: m.digits, maximumFractionDigits: m.digits }) + m.unit;
const rect = (x: number, y: number, w: number, h: number, r: number, fill: string) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`;
const text = (x: number, y: number, value: string, size: number, fill: string, weight = 400, anchor = "start") =>
  `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${escape(value)}</text>`;

function chart(theme: Theme, mobile: boolean, title: string, subtitle: string, badge: string, height: number, detail: string, body: string[]) {
  const t = themes[theme];
  const width = mobile ? 520 : 960;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title desc">
  <title id="title">${escape(title)} • ${escape(badge)}</title>
  <desc id="desc">${escape(subtitle)}. ${escape(detail)}</desc>
  <defs>
    <radialGradient id="sky" cx="0" cy="0" r="1">
      <stop stop-color="${t.sky}"/><stop offset="1" stop-color="${t.bg}"/>
    </radialGradient>
    <linearGradient id="sail" x2="1" y2="0">
      <stop stop-color="#538bfa"/><stop offset="1" stop-color="${t.accent}"/>
    </linearGradient>
  </defs>
  ${rect(0, 0, width, height, 24, "url(#sky)")}
  <g transform="${mobile ? "translate(35 36) scale(.27)" : "translate(58 54) scale(.4)"}">
    <path fill="${t.mint}" d="M-63 -56H59L43 -30H10L-22 23H-53L-21 -30H-63Z"/>
    <path fill="#7e98ff" d="M26 -18H54L28 25H0Z"/>
    <path fill="${t.ink}" d="M-61 37H47L20 56H-39Z"/>
  </g>
  <g font-family="Segoe UI, Helvetica, Arial, sans-serif" style="font-variant-numeric:tabular-nums">
    ${text(mobile ? 62 : 99, mobile ? 43 : 51, title, mobile ? 22 : 29, t.ink, 700)}
    ${text(mobile ? 20 : 99, mobile ? 84 : 80, subtitle, mobile ? 16 : 18, t.sub)}
    ${rect(mobile ? 349 : 708, mobile ? 18 : 27, mobile ? 154 : 220, mobile ? 34 : 40, 20, t.seal)}
    ${text(mobile ? 426 : 818, mobile ? 41 : 53, badge, mobile ? 15 : 17, t.mint, 600, "middle")}
    ${body.join("\n    ")}
  </g>
</svg>
`;
}

// Use a zero baseline and a shared scale per metric across outcomes.
export function comparison(
  theme: Theme,
  mobile: boolean,
  title: string,
  subtitle: string,
  badge: string,
  measures: [Measure, Measure],
  groups: Series[],
  caption: string,
) {
  const t = themes[theme];
  const fields = ["left", "right"] as const;
  const all = groups.flatMap((g) => g.rows);
  const maxima = fields.map((k) => Math.max(...all.map((row) => row[k])));
  const body: string[] = [];
  const desc: string[] = [];
  const inset = mobile ? 20 : 34;
  const column = (i: number) => (mobile ? 166 + i * 174 : 220 + i * 365);
  const track = mobile ? 155 : 222;
  let y = 128;
  for (const group of groups) {
    body.push(text(inset, y, group.name, mobile ? 16 : 18, t.sub, 600));
    measures.forEach((m, j) => body.push(text(column(j), y, m.title, mobile ? 16 : 19, t.text, 600)));
    y += 36;
    for (const [i, row] of group.rows.entries()) {
      const ours = i === 0;
      const ink = ours ? t.mint : t.text;
      if (ours) body.push(rect(mobile ? 9 : 18, y - 23, mobile ? 502 : 924, 46, 11, t.tint));
      body.push(text(inset, y + 7, row.name, mobile ? 18 : 20, ink, ours ? 700 : 500));
      fields.forEach((k, j) => {
        const x = column(j);
        const value = format(row[k], measures[j]);
        const width = Math.round((track * 10 * row[k]) / maxima[j]) / 10;
        const barY = mobile ? y + 8 : y - 8;
        const barH = mobile ? 7 : 16;
        body.push(
          rect(x, barY, track, barH, 5, t.track),
          rect(x, barY, width, barH, Math.min(5, width / 2), ours ? "url(#sail)" : t.bar),
          text(mobile ? x : x + 340, mobile ? y + 1 : y + 7, value, mobile ? 18 : 20, ink, ours ? 700 : 500, mobile ? "start" : "end"),
        );
        desc.push(`${group.name}, ${row.name}, ${measures[j].title} ${value}.`);
      });
      y += 47;
    }
    y += 15;
  }
  const notes = mobile ? caption.split(" • ") : [caption];
  notes.forEach((line, i) => body.push(text(inset, y + 22 * i, line, mobile ? 16 : 18, t.sub)));
  y += 22 * (notes.length - 1);
  return chart(theme, mobile, title, subtitle, badge, y + 29, desc.join(" ") + " " + caption, body);
}

export function examples(
  theme: Theme,
  mobile: boolean,
  version: string,
  label: string,
  programs: number,
  results: { name: string; below: number; n: number }[],
) {
  const t = themes[theme];
  const body: string[] = [];
  const desc: string[] = [];
  for (const [i, { name, below, n }] of results.entries()) {
    const y = 132 + i * 48;
    const score = `${below} of ${n}`;
    const track = mobile ? 231 : 587;
    const width = Math.round((track * 10 * below) / n) / 10;
    body.push(text(mobile ? 20 : 34, y + 7, name, 20, t.text, 500), rect(mobile ? 150 : 220, y - 9, track, 18, 6, t.track));
    if (width) body.push(rect(mobile ? 150 : 220, y - 9, width, 18, Math.min(width / 2, 6), "url(#sail)"));
    body.push(text(mobile ? 500 : 925, y + 7, score, 20, t.mint, 700, "end"));
    desc.push(`Against ${name}, ${score}.`);
  }
  return chart(
    theme,
    mobile,
    "Official Solana examples",
    `Instructions where ${label} used fewer CU • ${programs} programs`,
    version,
    270,
    desc.join(" "),
    body,
  );
}
