// Builds extension + CLI and stages the public assets the Worker serves (landing page, installer, CLI, extension zip).
import { execFileSync } from "node:child_process";
import { buildContent } from "./build-content.mjs";
import { build } from "esbuild";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = (process.env.ACM_DEFAULT_SERVER ?? readFileSync(join(root, "DEFAULT_SERVER"), "utf8")).trim();
const run = (cwd) => execFileSync("node", ["build.mjs"], { cwd: join(root, cwd), stdio: "inherit", env: { ...process.env, ACM_DEFAULT_SERVER: server } });
run("packages/extension");
run("packages/cli");
const pub = join(root, "packages/server/public");
rmSync(pub, { recursive: true, force: true });
mkdirSync(pub, { recursive: true });
// Official agent logos for the landing page (same set the extension uses).
const iconsSrc = readFileSync(join(root, "packages/protocol/src/agent-icons.ts"), "utf8");
const icons = JSON.parse(iconsSrc.slice(iconsSrc.indexOf("{"), iconsSrc.lastIndexOf("}") + 1));
const agents = [["claude", "Claude Code"], ["codex", "Codex"], ["gemini", "Gemini CLI"], ["antigravity", "Antigravity"], ["grok", "Grok"], ["muse", "Muse"], ["cursor", "Cursor"], ["opencode", "opencode"], ["windsurf", "Windsurf"], ["copilot", "Copilot"]];
const chips = agents.map(([k, n]) => `<span class="ag"><i>${icons[k]}</i>${n}</span>`).join("");
const OPENAI = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="100%" height="100%"><path fill="currentColor" d="M21.55 10.004a5.416 5.416 0 0 0-.478-4.501c-1.217-2.09-3.662-3.166-6.05-2.66A5.59 5.59 0 0 0 10.831 1C8.39.995 6.224 2.546 5.473 4.838A5.553 5.553 0 0 0 1.76 7.496a5.487 5.487 0 0 0 .691 6.5 5.416 5.416 0 0 0 .477 4.502c1.217 2.09 3.662 3.165 6.05 2.66A5.586 5.586 0 0 0 13.168 23c2.443.006 4.61-1.546 5.361-3.84a5.553 5.553 0 0 0 3.715-2.66 5.488 5.488 0 0 0-.693-6.497v.001zm-8.381 11.558a4.199 4.199 0 0 1-2.675-.954c.034-.018.093-.05.132-.074l4.44-2.53a.71.71 0 0 0 .364-.623v-6.176l1.877 1.069c.02.01.033.029.036.05v5.115c-.003 2.274-1.87 4.118-4.174 4.123zM4.192 17.78a4.059 4.059 0 0 1-.498-2.763c.032.02.09.055.131.078l4.44 2.53c.225.13.504.13.73 0l5.42-3.088v2.138a.068.068 0 0 1-.027.057L9.9 19.288c-1.999 1.136-4.552.46-5.707-1.51h-.001zM3.023 8.216A4.15 4.15 0 0 1 5.198 6.41l-.002.151v5.06a.711.711 0 0 0 .364.624l5.42 3.087-1.876 1.07a.067.067 0 0 1-.063.005l-4.489-2.559c-1.995-1.14-2.679-3.658-1.53-5.63h.001zm15.417 3.54l-5.42-3.088L14.896 7.6a.067.067 0 0 1 .063-.006l4.489 2.557c1.998 1.14 2.683 3.662 1.529 5.633a4.163 4.163 0 0 1-2.174 1.807V12.38a.71.71 0 0 0-.363-.623zm1.867-2.773a6.04 6.04 0 0 0-.132-.078l-4.44-2.53a.731.731 0 0 0-.729 0l-5.42 3.088V7.325a.068.068 0 0 1 .027-.057L14.1 4.713c2-1.137 4.555-.46 5.707 1.513.487.833.664 1.809.499 2.757h.001zm-11.741 3.81l-1.877-1.068a.065.065 0 0 1-.036-.051V6.559c.001-2.277 1.873-4.122 4.181-4.12.976 0 1.92.338 2.671.954-.034.018-.092.05-.131.073l-4.44 2.53a.71.71 0 0 0-.365.623l-.003 6.173v.002zm1.02-2.168L12 9.25l2.414 1.375v2.75L12 14.75l-2.415-1.375v-2.75z"/></svg>';
const DATAFAST_SNIPPET =
  server === "https://agentchrome.dev"
    ? '<script id="datafast-queue">window.datafast=window.datafast||function(){window.datafast.q=window.datafast.q||[];window.datafast.q.push(arguments);};</script>\n<script defer data-website-id="dfid_5YKfZ2oRZjj6I0TZf29cf" data-domain="agentchrome.dev" data-api-url="/api/events" src="/js/script.js"></script>'
    : "";
const fill = (t) =>
  t
    .replaceAll("__SERVER__", server)
    .replaceAll("__ANALYTICS__", DATAFAST_SNIPPET)
    .replace("__AGENT_CHIPS__", chips)
    .replace("__ICON_CLAUDE__", icons.claude)
    .replace("__ICON_OPENAI__", OPENAI);
for (const f of ["index.html", "install.sh", "install.ps1"]) writeFileSync(join(pub, f), fill(readFileSync(join(root, "site", f), "utf8")));
cpSync(join(root, "docs/media"), join(pub, "media"), { recursive: true });
// Privacy, terms and support pages share one layout.
const layout = readFileSync(join(root, "site/legal/_layout.html"), "utf8");
for (const [file, title] of [["privacy", "Privacy policy"], ["terms", "Terms of service"], ["support", "Support"]]) {
  const body = readFileSync(join(root, "site/legal", `${file}.html`), "utf8");
  mkdirSync(join(pub, file), { recursive: true });
  writeFileSync(join(pub, file, "index.html"), layout.replace("__TITLE__", title).replace("__BODY__", body).replaceAll("__ANALYTICS__", DATAFAST_SNIPPET));
}
cpSync(join(pub, "install.sh"), join(pub, "install"));
cpSync(join(root, "packages/cli/dist/cli.mjs"), join(pub, "cli.mjs"));
cpSync(join(root, "packages/extension/agentchrome-extension.zip"), join(pub, "agentchrome-extension.zip"));
cpSync(join(root, "brand/logo.svg"), join(pub, "logo.svg"));
cpSync(join(root, "brand/icons/icon512.png"), join(pub, "icon-512.png"));
cpSync(join(root, "brand/icons/icon256.png"), join(pub, "icon-256.png"));
cpSync(join(root, "brand/social-card.png"), join(pub, "social-card.png"));
// The install walkthrough and landing-page Stageshow demos (React + the Stageshow kit).
await build({
  entryPoints: {
    "install-demo": join(root, "site/install-demo/src/main.tsx"),
    showcase: join(root, "site/showcase/main.tsx"),
  },
  outdir: pub,
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2020",
  jsx: "automatic",
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
// The Worker needs each video's size to answer Range requests (packages/server/src/range.ts).
const videoSizes = readdirSync(join(pub, "media"))
  .filter((f) => f.endsWith(".mp4"))
  .map((f) => `/media/${f}\n  X-Media-Size: ${statSync(join(pub, "media", f)).size}\n`)
  .join("");
writeFileSync(join(pub, "_headers"), videoSizes + "/install\n  Content-Type: text/plain; charset=utf-8\n/install.ps1\n  Content-Type: text/plain; charset=utf-8\n/install.sh\n  Content-Type: text/plain; charset=utf-8\n/cli.mjs\n  Content-Type: text/javascript; charset=utf-8\n");
const pageCount = buildContent({
  root,
  pub,
  server,
  layout: readFileSync(join(root, "site/content-layout.html"), "utf8").replaceAll("__ANALYTICS__", DATAFAST_SNIPPET),
});
console.log(`public assets staged for ${server} (${pageCount} content pages)`);
