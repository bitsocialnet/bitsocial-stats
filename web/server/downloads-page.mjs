// A standalone, script-free page. Links always point at the local download
// handler so a saved link never embeds a temporary storage credential.
const day = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const month = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "long",
  timeZone: "UTC",
});
const count = new Intl.NumberFormat("en-US");
const repo = "https://github.com/bitsocialnet/bitsocial-stats";

function formatSize(bytes) {
  if (bytes < 1000) return count.format(bytes) + " B";
  const index = Math.min(3, Math.floor(Math.log10(bytes) / 3));
  return (bytes / 1000 ** index).toFixed(1) + " " + ["B", "kB", "MB", "GB"][index];
}

function formatFile(file) {
  const { id, sha256, bytes, start, end, days } = file;
  if (
    typeof id !== "string" ||
    typeof sha256 !== "string" ||
    !/^(all|\d{4}-(?:0[1-9]|1[0-2]))$/.test(id) ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    ![bytes, start, end, days].every(Number.isSafeInteger) ||
    bytes <= 0 ||
    days <= 0 ||
    start < 0 ||
    end < start
  ) {
    throw new Error("Invalid public download metadata");
  }
  const label = id === "all" ? "Full archive" : month.format(start * 1000);
  const range = day.format(start * 1000) + " – " + day.format(end * 1000);
  const filename = `bitsocial-stats-${id}.zip`;
  const heading = id === "all" ? "h2" : "h3";
  return `<div class="file">
    <div>
      <${heading}>${label}${!file.closed && id !== "all" ? ' <span class="open">In progress</span>' : ""}</${heading}>
      <p>${range} · ${count.format(days)} ${days === 1 ? "day" : "days"}</p>
    </div>
    <a class="download" href="/downloads/${id}.zip" download="${filename}" aria-label="Download ${label} ZIP, ${formatSize(bytes)}">
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M10 2v10m-4-4 4 4 4-4M3 13v3a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3"/>
      </svg>${id === "all" ? "Download " : ""}ZIP · ${formatSize(bytes)}
    </a>
    <details class="verify">
      <summary>SHA-256<span class="sr"> for ${label}</span> · ${count.format(bytes)} bytes</summary>
      <code>${sha256}</code>
    </details>
  </div>`;
}

function fileList(manifest, full) {
  if (!full) {
    return `<section class="box empty"><h2>Downloads unavailable</h2>
      <p>This instance has no published archive right now. Try again later or
      <a href="https://stats.bitsocial.net/downloads">check the public archive</a>.</p>
    </section>`;
  }
  const months = manifest.files
    .filter((file) => file.id !== "all")
    .sort((a, b) => b.start - a.start);
  const generated = new Date(manifest.generatedAt).toISOString();
  const fullSection = `<section class="box full" aria-label="Complete history">
      ${formatFile(full)}
      <footer>
        <span>Built <time datetime="${generated}">${generated.slice(0, 16).replace("T", " ")} UTC</time></span>
        <a href="/downloads/SHA256SUMS">Checksums</a>
        <a href="/api/v1/archives">JSON manifest</a>
      </footer>
    </section>`;
  if (!months.length) return fullSection;
  return `${fullSection}
    <section aria-labelledby="months">
      <h2 id="months">Monthly archives</h2>
      <p>Save individual months to update a local copy. Dates use UTC. Files marked “In progress” can change.</p>
      <div class="box">${months.map(formatFile).join("")}</div>
    </section>`;
}

export function renderDownloadsPage(manifest) {
  const full = manifest?.files.find(({ id }) => id === "all");
  const files = fileList(manifest, full);
  const digest = full?.sha256;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download data · Bitsocial Stats</title>
<link rel="icon" href="/favicon.ico">
<style>
@font-face{font-family:Exo;src:url('/fonts/exo/latin.woff2') format('woff2');font-weight:400 900;font-display:swap}
:root{color-scheme:light dark;--bg:#f6f7f9;--panel:#fff;--line:#e4e7ec;--ink:#111318;--secondary:#4b5563;--accent:#1a4fd0}
@media(prefers-color-scheme:dark){
  :root{--bg:#0c0c10;--panel:#121218;--line:#262630;--ink:#e5e7eb;--secondary:#9ca3af;--accent:#65a2ff}
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:0.875rem/1.55 Manrope,system-ui,sans-serif;font-variant-numeric:tabular-nums}
header{border-bottom:1px solid var(--line);background:var(--panel)}
main,nav{max-width:54rem;margin:auto;padding:0 1.25rem}
nav,.brand,.download,footer{display:flex;align-items:center;flex-wrap:wrap;gap:.6rem}
nav{min-height:4.25rem;justify-content:space-between}
nav a{padding:.5rem 0}
.brand,h1,h2,h3{font:600 1.1rem/1.3 Exo,sans-serif;letter-spacing:-.01em;margin:0;color:var(--ink)}
.brand span span{font-weight:500;color:var(--secondary)}
main{padding-block:2rem 4rem}
h1{font-size:2rem;letter-spacing:-.02em}
h2{font-size:1.2rem}
h3{font-size:1rem}
p{margin:.35rem 0 0;color:var(--secondary)}
a,summary{color:var(--accent);text-decoration:none;font-weight:600}
a:hover,summary:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
section{margin-top:2rem}
.box{background:var(--panel);border:1px solid var(--line);border-radius:14px;margin-top:1rem}
.empty{padding:1.25rem}
.full{margin-top:1.5rem}
.full h2{font-size:1.25rem}
.file{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.25rem 1rem;align-items:center;padding:1rem 1.25rem .6rem}
.file p{font-size:.8125rem}
.file+.file,footer{border-top:1px solid var(--line)}
.download{border:1px solid var(--line);border-radius:2rem;padding:.65rem 1rem;min-height:44px;gap:.5rem;justify-content:center;font-size:.8125rem}
.download:hover{border-color:var(--accent);text-decoration:none}
.full .download{background:#1a4fd0;color:#fff;border-color:transparent}
.full .download:hover{background:#163fa0}
.open{color:var(--secondary);font:500 .75rem system-ui;white-space:nowrap;margin-left:.4rem}
.verify,footer{color:var(--secondary);font-size:.8rem;gap:.5rem 1rem}
.verify{grid-column:1/-1}
.verify summary{width:fit-content;max-width:100%;font-size:.8rem;color:var(--secondary)}
footer{padding:.9rem 1.25rem}
footer span{margin-right:auto}
summary{cursor:pointer;padding:.5rem 0}
details{min-width:0}
code{display:block;font:.8125rem/1.65 ui-monospace,monospace;overflow-wrap:anywhere;user-select:all}
details code{padding-bottom:.75rem}
pre{white-space:pre-wrap;border:1px solid var(--line);background:var(--panel);border-radius:.75rem;padding:1rem}
.sr{position:absolute;clip-path:inset(50%);height:1px;width:1px;overflow:hidden}
@media(max-width:36rem){
  main,nav{padding-inline:1rem}
  .file{grid-template-columns:minmax(0,1fr);padding:1rem}
  .verify{grid-row:2}
  footer span{width:100%}
}
</style>
</head>
<body>
<header><nav aria-label="Bitsocial Stats">
  <a class="brand" href="/"><img src="/logos/bitsocial.webp" alt="" width="28" height="28"><span>Bitsocial <span>Stats</span></span></a>
  <a href="/?range=all">View dashboard</a>
</nav></header>
<main>
  <h1>Download data</h1>
  <p>Keep a copy of Bitsocial’s network history or run the dashboard yourself. Daily exports include public chart measurements and minute-by-minute counts through the previous UTC day. Private diagnostics are excluded.</p>
  ${files}
  <section aria-labelledby="setup">
    <h2 id="setup">Run your own dashboard</h2>
    <p>Install Git, Python 3.10 or newer, and Docker with Compose v2. Start Docker, then run these commands to download the latest full archive, verify its checksum and start the viewer.</p>
    <pre><code>git clone ${repo}.git
cd bitsocial-stats
python3 deploy/import_history.py</code></pre>
    <p>Open <a href="http://127.0.0.1:3302/?range=all">the local dashboard</a>. The viewer works without an R2 account or access to the original server after import.</p>
    <details>
      <summary>Import a ZIP you already saved</summary>
      <p>Put the ZIP in the repository folder. Use the file name and SHA-256 checksum you saved together. The example below is for ${digest ? "the latest full archive" : "a saved copy"}.</p>
      <pre><code>python3 deploy/import_history.py bitsocial-stats-all.zip --sha256 ${digest || "YOUR_SAVED_SHA256"}</code></pre>
    </details>
    <p>The viewer uses hourly measurements. Minute counts are included for analysis. To keep collecting new data, follow the <a href="${repo}#continue-collecting">live setup instructions</a>.</p>
    <p><a href="${repo}">Source and self-hosting instructions</a></p>
  </section>
</main>
</body>
</html>`;
}
