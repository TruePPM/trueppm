#!/usr/bin/env node
// Cut a frozen docs version from a release tag.
//
//   node scripts/cut-docs-version.mjs <tag> <slug>   # e.g. v0.4.0 0.4
//   node scripts/cut-docs-version.mjs --check        # every committed snapshot
//                                                    # still equals its tag
//   node scripts/cut-docs-version.mjs --self-test
//
// Why not let the starlight-versions plugin do it: on a build with a new entry
// in `versions`, the plugin copies the CURRENT docs tree. By the time a version
// is cut, `main` usually documents the next release, so that copy would publish
// unreleased behavior under the old version's name. This reads the tag instead,
// with `git archive` into a temp directory, and never touches the checkout.
// The plugin finds the directory already there and copies nothing.
//
// What it writes (all under packages/website/src/, the layout the plugin reads):
//   content/docs/<slug>/             the pages at the tag
//   content/docs/<slug>/_*.mdx       partials those pages import
//   content/versions/<slug>.json     the sidebar at the tag, plus the tag name
//   assets/<dir>/<slug>/             the images those pages use, at the tag
//
// Frozen or shared, per import:
//   - images and `_release-status.mdx` are FROZEN. Both change with every
//     release, and a 0.4 page showing a 0.5 screenshot or version is wrong.
//   - `@astrojs/starlight/components` is SHARED. It is a package, not our
//     content, and its version is pinned by the site's lockfile.
//   - anything else is an error, so a new kind of import gets a decision here.
//
// The only changes made to a page, each a mechanical text edit (the plugin
// reprints the whole file through remark, which would make the diff against the
// tag unreadable):
//   1. front matter gains `slug` (Astro would publish `0.4/` as `04/`),
//      `editUrl: false` (a frozen page has no edit to offer) and
//      `lastUpdated` (the tag's date, not the date of the cut);
//   2. site links gain the `/<slug>` prefix;
//   3. image and partial paths point at the frozen copies;
//   4. repository URLs on `main` point at the tag, in fences, code spans,
//      autolinks, link targets and plain body text alike, so they keep working
//      after a file moves;
//   5. a "Ships in 0.Y" callout title becomes "Not in <slug>". The body and the
//      text it covers stay: deleting the callout would leave the page claiming
//      behavior that <slug> does not have.
//
// --check regenerates every snapshot in memory and compares it with the tree.
// The freshness gates skip frozen versions, so this is what notices an edit made
// to one by accident (a find-and-replace over the docs tree, usually).
//
// Exit codes: 0 ok; 1 a snapshot differs from its tag; 2 usage or setup error.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SITE_REL = "packages/website";
const SITE_URL = "https://docs.trueppm.com";
// Both project paths the docs link to; the suite one is where the code lives.
const REPO_MAIN_RE =
  /(https:\/\/gitlab\.com\/trueppm\/trueppm(?:-suite)?\/-\/(?:blob|tree|raw)\/)main(?=[/#?)\s"'`>]|$)/g;
const SLUG_RE = /^\d+\.\d+$/;
const SHARED_IMPORTS = new Set(["@astrojs/starlight/components"]);

class CutError extends Error {}

/** UTF-16 code-unit order, so a snapshot is listed the same way in any locale. */
function compareCodeUnits(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** Version order for `X.Y` slugs, where 0.10 follows 0.9. */
function compareSlugs(a, b) {
  const [aMajor, aMinor] = a.split(".").map(Number);
  const [bMajor, bMinor] = b.split(".").map(Number);
  // A stray file name in content/versions/ is not X.Y and yields NaN.
  return aMajor - bMajor || aMinor - bMinor || compareCodeUnits(a, b);
}

// A git hook exports GIT_DIR and friends, which override `-C` and would point the
// self-test's `init` and `commit` at the real repository.
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);
const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], {
    env: gitEnv,
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "pipe"],
  });

function walk(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory()
        ? walk(full, base)
        : [path.relative(base, full)];
    })
    .sort(compareCodeUnits);
}

/** The published path of a docs file, as Astro derives it from the file name. */
function pageSlug(rel) {
  const slug = rel.replace(/\.mdx?$/, "").toLowerCase();
  if (!/^[a-z0-9/_-]+$/.test(slug)) {
    throw new CutError(`${rel}: cannot derive a slug from this file name`);
  }
  return slug === "index" ? "" : slug.replace(/\/index$/, "");
}

/** Rewrite one page. Files it depends on are added to `needs`. */
function freezePage(text, { rel, tag, slug, date, needs }) {
  const lines = text.split("\n");
  if (lines[0] !== "---") throw new CutError(`${rel}: no front matter`);
  const fmEnd = lines.indexOf("---", 1);
  if (fmEnd < 0) throw new CutError(`${rel}: front matter is not closed`);
  const front = lines.slice(1, fmEnd);
  for (const key of ["slug", "editUrl", "lastUpdated"]) {
    if (front.some((line) => line.startsWith(`${key}:`))) {
      throw new CutError(`${rel}: already sets \`${key}\`; decide how to merge`);
    }
  }

  const pageDir = path.posix.dirname(rel);
  const relativeTarget = (target) => {
    // Resolve inside src/ to tell a page or asset inside the docs tree (moves
    // with it, unchanged) from a file outside it (needs a frozen copy).
    const resolved = path.posix.join("content/docs", pageDir, target);
    if (resolved.startsWith("content/docs/") || resolved === "content/docs") {
      return target;
    }
    if (!resolved.startsWith("assets/")) {
      throw new CutError(`${rel}: ${target} leaves the docs tree`);
    }
    const file = resolved.replace(/[#?].*$/, "");
    const frozen = path.posix.join(
      path.posix.dirname(file),
      slug,
      path.posix.basename(file),
    );
    needs.set(file, frozen);
    return path.posix.relative(
      path.posix.join("content/docs", slug, pageDir),
      frozen,
    );
  };
  const freezeUrl = (url) => {
    if (url.startsWith("/") && !url.startsWith("//")) return `/${slug}${url}`;
    if (url === SITE_URL || url.startsWith(`${SITE_URL}/`)) {
      return `${SITE_URL}/${slug}${url.slice(SITE_URL.length) || "/"}`;
    }
    const pinned = pinRepo(url);
    if (pinned !== url) return pinned;
    return /^\.\.?\//.test(url) ? relativeTarget(url) : url;
  };
  // Applies to every body line (fences, code spans, autolinks, plain text): a
  // `curl` of a raw file on main would hand a reader of the old docs
  // unreleased content.
  const pinRepo = (text) => text.replace(REPO_MAIN_RE, `$1${tag}`);
  const freezeProse = (prose) =>
    prose
      .replace(/(\]\(\s*<?)([^)\s>]+)/g, (_, open, url) => open + freezeUrl(url))
      .replace(
        /(\b(?:href|src)=["'])([^"'{}]+)/g,
        (_, open, url) => open + freezeUrl(url),
      );

  const frozenFront = front.map((line) =>
    line.replace(
      /^(\s*(?:-\s+)?link:\s*["']?)([^"'\s]+)/,
      (_, open, url) => open + freezeUrl(url),
    ),
  );
  const published = [slug, pageSlug(rel)].filter(Boolean).join("/");
  frozenFront.push(
    `slug: "${published}"`,
    "editUrl: false",
    `lastUpdated: ${date}`,
  );

  let fence = null;
  const freezeLine = (line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && !line.trim().slice(marker.length)) {
        fence = null;
      }
      return pinRepo(line);
    }
    if (marker) {
      fence = marker;
      return line;
    }
    // An ESM import, which only .mdx has: in .md, `import` starts prose.
    const imported = rel.endsWith(".mdx")
      ? /^(import\s.*?["'])([^"']+)(["'];?\s*)$/.exec(line)
      : null;
    if (imported) {
      const [, open, from, close] = imported;
      if (SHARED_IMPORTS.has(from)) return line;
      const source = path.posix.join("content/docs", pageDir, from);
      const name = path.posix.basename(source);
      if (!name.startsWith("_") || !name.endsWith(".mdx")) {
        throw new CutError(`${rel}: imports ${from}; decide freeze or share`);
      }
      // The leading underscore keeps the partial from publishing as a page.
      const frozen = `content/docs/${slug}/${name}`;
      needs.set(source, frozen);
      const target = path.posix.relative(
        path.posix.join("content/docs", slug, pageDir),
        frozen,
      );
      const href = target.startsWith(".") ? target : `./${target}`;
      return `${open}${href}${close}`;
    }
    const callout =
      /^(\s*:::\w+\[)(?:Ships|Coming|Lands) in (\d+)\.(\d+)[^\]]*(\]\s*)$/.exec(
        line,
      );
    if (callout) {
      const [, open, major, minor, close] = callout;
      const [slugMajor, slugMinor] = slug.split(".").map(Number);
      if ((major - slugMajor || minor - slugMinor) <= 0) {
        throw new CutError(
          `${rel}: "${line.trim()}" names a version that ${tag} already has`,
        );
      }
      return `${open}Not in ${slug}${close}`;
    }
    const reference = /^(\s{0,3}\[(?!\^)[^\]]+\]:\s*<?)([^\s>]+)(.*)$/.exec(line);
    if (reference) {
      return reference[1] + freezeUrl(reference[2]) + reference[3];
    }
    // Code spans show text to type, not links to follow.
    return line
      .split(/(`+[^`]*`+)/)
      .map((part, i) => (i % 2 ? part : freezeProse(part)))
      .join("");
  };
  const body = lines.slice(fmEnd + 1).map((line) => pinRepo(freezeLine(line)));
  return ["---", ...frozenFront, "---", ...body].join("\n");
}

/** The `sidebar` in a tag's astro.config.mjs, evaluated without its packages. */
async function readSidebar(configText, workDir) {
  const names = [];
  const code = configText.replace(
    /^import\s+(?:\{([^}]*)\}|(\w+))\s+from\s+["'][^"']+["'];?\s*$/gm,
    (_, named, single) => {
      names.push(...(named ? named.split(",") : [single]));
      return "";
    },
  );
  const stubs = names
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) =>
      name === "starlight" || name === "defineConfig"
        ? `const ${name} = (options) => options;`
        : `const ${name} = () => ({});`,
    );
  const file = path.join(workDir, "config.mjs");
  writeFileSync(file, `${stubs.join("\n")}\n${code}`);
  const config = (await import(pathToFileURL(file).href)).default;
  const sidebar = config.integrations?.find((item) => item?.sidebar)?.sidebar;
  if (!Array.isArray(sidebar) || sidebar.length === 0) {
    throw new CutError("no sidebar found in the tag's astro.config.mjs");
  }
  return sidebar;
}

/** Every file of the snapshot, as a map of path (under src/) to contents. */
async function buildSnapshot(root, tag, slug) {
  if (!SLUG_RE.test(slug)) throw new CutError(`slug must be X.Y, got ${slug}`);
  try {
    git(root, "rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`);
  } catch {
    throw new CutError(
      `tag ${tag} is not in this clone; run: git fetch origin tag ${tag} --no-tags`,
    );
  }
  const date = git(root, "log", "-1", "--format=%cs", `refs/tags/${tag}`)
    .toString()
    .trim();
  const work = mkdtempSync(path.join(tmpdir(), "cut-docs-version-"));
  try {
    const tar = path.join(work, "site.tar");
    git(root, "archive", "-o", tar, `refs/tags/${tag}`, SITE_REL);
    execFileSync("tar", ["-xf", tar, "-C", work]);
    const src = path.join(work, SITE_REL, "src");
    const docs = path.join(src, "content/docs");
    const out = new Map();
    const needs = new Map();
    for (const rel of walk(docs)) {
      // The tag may itself hold earlier frozen versions.
      if (SLUG_RE.test(rel.split(path.sep)[0])) continue;
      if (!/\.mdx?$/.test(rel)) {
        throw new CutError(`${rel}: not a page; decide how to freeze it`);
      }
      const text = readFileSync(path.join(docs, rel), "utf8");
      out.set(
        `content/docs/${slug}/${rel}`,
        Buffer.from(freezePage(text, { rel, tag, slug, date, needs })),
      );
    }
    if (out.size === 0) throw new CutError(`no docs pages at ${tag}`);
    for (const [source, frozen] of needs) {
      const file = path.join(src, source);
      if (!existsSync(file)) {
        throw new CutError(`${source} is used by a page but absent at ${tag}`);
      }
      out.set(frozen, readFileSync(file));
    }
    const config = path.join(work, SITE_REL, "astro.config.mjs");
    const sidebar = await readSidebar(readFileSync(config, "utf8"), work);
    out.set(
      `content/versions/${slug}.json`,
      Buffer.from(`${JSON.stringify({ tag, sidebar }, null, 2)}\n`),
    );
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Files on disk that belong to the snapshot, wherever they live under src/. */
function snapshotFiles(src, slug) {
  const assetDirs = existsSync(path.join(src, "assets"))
    ? readdirSync(path.join(src, "assets"))
    : [];
  return [
    `content/docs/${slug}`,
    ...assetDirs.map((dir) => `assets/${dir}/${slug}`),
  ]
    .flatMap((dir) => walk(path.join(src, dir)).map((rel) => `${dir}/${rel}`))
    .concat(
      existsSync(path.join(src, `content/versions/${slug}.json`))
        ? [`content/versions/${slug}.json`]
        : [],
    );
}

async function cut(root, tag, slug) {
  const src = path.join(root, SITE_REL, "src");
  const snapshot = await buildSnapshot(root, tag, slug);
  const existing = snapshotFiles(src, slug);
  if (existing.length > 0) {
    throw new CutError(
      `a ${slug} snapshot already exists (${existing[0]}, ...); delete it first`,
    );
  }
  for (const [rel, content] of snapshot) {
    const file = path.join(src, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  console.log(`Cut docs version ${slug} from ${tag}: ${snapshot.size} files.`);
  return 0;
}

async function check(root) {
  const src = path.join(root, SITE_REL, "src");
  const docs = path.join(src, "content/docs");
  const versions = path.join(src, "content/versions");
  const slugs = new Set([
    ...walk(versions).map((file) => file.replace(/\.json$/, "")),
    // A version directory with no versions/<slug>.json would be skipped by the
    // freshness gates and frozen by nothing.
    ...(existsSync(docs) ? readdirSync(docs) : []).filter((d) =>
      SLUG_RE.test(d),
    ),
  ]);
  if (slugs.size === 0) {
    throw new CutError(`no docs versions found under ${SITE_REL}/src`);
  }
  let differences = 0;
  const report = (message) => {
    differences += 1;
    console.error(`VIOLATION: ${message}`);
  };
  for (const slug of [...slugs].sort(compareSlugs)) {
    const manifest = path.join(versions, `${slug}.json`);
    if (!existsSync(manifest)) {
      report(`content/docs/${slug}/ has no content/versions/${slug}.json`);
      continue;
    }
    const { tag } = JSON.parse(readFileSync(manifest, "utf8"));
    if (!tag) {
      report(`content/versions/${slug}.json does not name its tag`);
      continue;
    }
    const snapshot = await buildSnapshot(root, tag, slug);
    const onDisk = new Set(snapshotFiles(src, slug));
    for (const [rel, content] of snapshot) {
      if (!onDisk.delete(rel)) report(`${rel} is missing`);
      else if (!readFileSync(path.join(src, rel)).equals(content)) {
        report(`${rel} differs from ${tag}`);
      }
    }
    for (const rel of onDisk) report(`${rel} is not in ${tag}`);
    if (differences === 0) {
      console.log(`OK: ${snapshot.size} files of docs ${slug} match ${tag}.`);
    }
  }
  if (differences > 0) {
    console.error(
      "\nA frozen docs version must equal its tag. Restore it with git, or" +
        "\ndelete it and run scripts/cut-docs-version.mjs <tag> <slug> again.",
    );
    return 1;
  }
  return 0;
}

// ------------------------------------------------------------------ self-test

async function selfTest() {
  const root = mkdtempSync(path.join(tmpdir(), "cut-docs-version-test-"));
  const src = path.join(root, SITE_REL, "src");
  const write = (rel, text) => {
    const file = path.join(root, SITE_REL, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const read = (rel) => readFileSync(path.join(src, rel), "utf8");
  const commit = (message) => {
    git(root, "add", "-A");
    git(
      root,
      ...["-c", "user.name=t", "-c", "user.email=t@example.invalid"],
      ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
      ...["commit", "-q", "--no-gpg-sign", "-m", message],
    );
  };
  let failed = 0;
  const expect = (label, ok) => {
    if (!ok) failed += 1;
    (ok ? console.log : console.error)(
      `SELF-TEST ${ok ? "OK" : "FAILED"}: ${label}.`,
    );
  };
  const quietCheck = async () => {
    const { log, error } = console;
    console.log = console.error = () => {};
    try {
      return await check(root);
    } finally {
      Object.assign(console, { log, error });
    }
  };
  const rejects = async (label, wanted, run) => {
    try {
      await run();
      expect(label, false);
    } catch (error) {
      expect(label, error instanceof CutError && error.message.includes(wanted));
    }
  };

  const config = (label) =>
    `import { defineConfig } from "astro/config";
import { unified } from "@astrojs/markdown-remark";
import starlight from "@astrojs/starlight";
const processor = unified({});
export default defineConfig({
  integrations: [starlight({ sidebar: [{ label: "${label}", items: [{ slug: "features/a" }] }] })],
});
`;
  const page = `---
title: A
---

[page](/features/b/#x) and [rel](../b/) and \`[code](/untouched/)\`
[abs](https://docs.trueppm.com/features/b/) [out](https://example.com/x)
[adr](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1.md)
[suite](https://gitlab.com/trueppm/trueppm-suite/-/blob/main/docs/adr/2.md)
![shot](../../../assets/shots/s.webp) <a href="/features/b/">b</a>
See https://gitlab.com/trueppm/trueppm/-/tree/main/docs as plain text.
Autolink <https://gitlab.com/trueppm/trueppm/-/blob/main/NOTICE> here.
Span \`curl https://gitlab.com/trueppm/trueppm/-/raw/main/x\` here.

[ref]: /features/b/

:::note[Ships in 0.5]
Later.
:::

\`\`\`md
[fenced](/untouched/)
:::note[Ships in 0.5]
curl -sL https://gitlab.com/trueppm/trueppm/-/raw/main/values.yaml
\`\`\`
`;
  const home = `---
title: Home
hero:
  actions:
    - text: Go
      link: /features/a/
---
import { Card } from "@astrojs/starlight/components";
import { SHIPPED } from "../_status.mdx";
`;
  try {
    git(root, "init", "-q");
    write("astro.config.mjs", config("Old"));
    write("src/content/docs/index.mdx", home);
    write("src/content/docs/features/a.md", page);
    write("src/content/docs/features/index.md", "---\ntitle: F\n---\n");
    write("src/content/_status.mdx", 'export const SHIPPED = "0.4";\n');
    write("src/assets/shots/s.webp", "old-image");
    commit("tagged");
    git(root, "tag", "v0.4.0");
    // The live tree moves on. None of this may reach the snapshot.
    write("astro.config.mjs", config("New"));
    write("src/content/docs/features/a.md", "---\ntitle: A\n---\nLIVE 0.5\n");
    write("src/content/docs/features/new.md", "---\ntitle: N\n---\nLIVE 0.5\n");
    write("src/content/_status.mdx", 'export const SHIPPED = "0.5";\n');
    write("src/assets/shots/s.webp", "new-image");
    commit("live");

    await cut(root, "v0.4.0", "0.4");
    const a = read("content/docs/0.4/features/a.md");
    const index = read("content/docs/0.4/index.mdx");
    expect("content comes from the tag, not the live tree", !a.includes("LIVE"));
    expect(
      "a page added after the tag is absent",
      !existsSync(path.join(src, "content/docs/0.4/features/new.md")),
    );
    expect(
      "the live tree is not modified",
      read("content/docs/features/a.md").includes("LIVE"),
    );
    expect(
      "site links gain the version, in every form",
      a.includes("[page](/0.4/features/b/#x)") &&
        a.includes("(https://docs.trueppm.com/0.4/features/b/)") &&
        a.includes('href="/0.4/features/b/"') &&
        a.includes("[ref]: /0.4/features/b/") &&
        index.includes("link: /0.4/features/a/"),
    );
    expect(
      "relative and external links are left alone",
      a.includes("[rel](../b/)") && a.includes("(https://example.com/x)"),
    );
    expect(
      "code spans and fences are left alone",
      a.includes("`[code](/untouched/)`") &&
        a.includes("[fenced](/untouched/)\n:::note[Ships in 0.5]"),
    );
    expect(
      "repository links are pinned to the tag",
      a.includes("/-/blob/v0.4.0/docs/adr/1.md") &&
        a.includes("trueppm-suite/-/blob/v0.4.0/docs/adr/2.md") &&
        a.includes("/-/raw/v0.4.0/values.yaml\n") &&
        a.includes("/-/tree/v0.4.0/docs as plain text") &&
        a.includes("<https://gitlab.com/trueppm/trueppm/-/blob/v0.4.0/NOTICE>") &&
        a.includes("`curl https://gitlab.com/trueppm/trueppm/-/raw/v0.4.0/x`") &&
        !/\/-\/(raw|blob|tree)\/main/.test(a),
    );
    expect(
      "a future-release callout is retitled and keeps its body",
      a.includes(":::note[Not in 0.4]\nLater.\n:::"),
    );
    expect(
      "the image is the tag's copy",
      a.includes("](../../../../assets/shots/0.4/s.webp)") &&
        read("assets/shots/0.4/s.webp") === "old-image",
    );
    expect(
      "the partial is the tag's copy; the package import is shared",
      index.includes('from "./_status.mdx"') &&
        index.includes('from "@astrojs/starlight/components"') &&
        read("content/docs/0.4/_status.mdx").includes('"0.4"'),
    );
    expect(
      "slugs keep the dot, and index pages publish at their directory",
      a.includes('slug: "0.4/features/a"') &&
        index.includes('slug: "0.4"\n') &&
        read("content/docs/0.4/features/index.md").includes(
          'slug: "0.4/features"',
        ),
    );
    const manifest = JSON.parse(read("content/versions/0.4.json"));
    expect(
      "the sidebar is the tag's",
      manifest.tag === "v0.4.0" && manifest.sidebar[0].label === "Old",
    );

    expect("--check accepts an untouched snapshot", (await quietCheck()) === 0);
    const cases = [
      ["an edited page", "content/docs/0.4/features/a.md"],
      ["an edited image", "assets/shots/0.4/s.webp"],
      ["an edited sidebar", "content/versions/0.4.json"],
    ];
    for (const [label, rel] of cases) {
      const file = path.join(src, rel);
      const original = readFileSync(file);
      writeFileSync(file, `${original}\n`);
      expect(`--check catches ${label}`, (await quietCheck()) === 1);
      writeFileSync(file, original);
    }
    write("src/content/docs/0.4/features/extra.md", "x");
    expect("--check catches an added page", (await quietCheck()) === 1);
    rmSync(path.join(src, "content/docs/0.4/features/extra.md"));
    const partial = path.join(src, "content/docs/0.4/_status.mdx");
    const partialText = readFileSync(partial);
    rmSync(partial);
    expect("--check catches a removed file", (await quietCheck()) === 1);
    writeFileSync(partial, partialText);
    write("src/content/docs/0.3/features/x.md", "x");
    expect(
      "--check catches a version directory with no manifest",
      (await quietCheck()) === 1,
    );
    rmSync(path.join(src, "content/docs/0.3"), { recursive: true });
    write("src/content/docs/0.9/features/x.md", "x");
    write("src/content/docs/0.10/features/x.md", "x");
    const reported = [];
    const { log, error } = console;
    console.log = () => {};
    console.error = (message) => reported.push(message);
    try {
      await check(root);
    } finally {
      Object.assign(console, { log, error });
    }
    expect(
      "--check reports versions in numeric order",
      /docs\/0\.9\/[\s\S]*docs\/0\.10\//.test(reported.join("\n")),
    );
    rmSync(path.join(src, "content/docs/0.9"), { recursive: true });
    rmSync(path.join(src, "content/docs/0.10"), { recursive: true });

    await rejects("a second cut is refused", "already exists", () =>
      cut(root, "v0.4.0", "0.4"),
    );
    await rejects("a missing tag is refused", "not in this clone", () =>
      cut(root, "v9.9.9", "9.9"),
    );
    write(
      "src/content/docs/features/c.mdx",
      '---\ntitle: C\n---\nimport X from "../../../components/X.astro";\n',
    );
    commit("new import kind");
    git(root, "tag", "v0.5.0");
    await rejects("a callout for a shipped version is refused", "already has", () =>
      cut(root, "v0.4.0", "0.6"),
    );
    await rejects("an import nobody decided on is refused", "freeze or share", () =>
      cut(root, "v0.5.0", "0.5"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

const args = process.argv.slice(2);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
try {
  if (args.length === 1 && args[0] === "--self-test") {
    process.exitCode = await selfTest();
  } else if (args.length === 1 && args[0] === "--check") {
    process.exitCode = await check(repoRoot);
  } else if (args.length === 2 && !args[0].startsWith("-")) {
    process.exitCode = await cut(repoRoot, args[0], args[1]);
  } else {
    console.error(
      "usage: cut-docs-version.mjs <tag> <slug> | --check | --self-test",
    );
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof CutError)) throw error;
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 2;
}
