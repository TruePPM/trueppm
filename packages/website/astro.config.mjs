import { defineConfig } from "astro/config";
import { unified } from "@astrojs/markdown-remark";
import starlight from "@astrojs/starlight";
import starlightVersions from "starlight-versions";
import rehypeMermaid from "rehype-mermaid";

// The "cut-off words" bug. Mermaid emits a single self-closed `<br />` inside
// each multi-line <foreignObject> label, but Astro's HTML serialization renders
// it as `<br></br>`. HTML parsers read the stray `</br>` as a SECOND start tag,
// so one intended break became two: every two-line label rendered three lines
// tall and clipped its last line out of the fixed-height (Mermaid-measured) box.
// It hit every multi-line label across the docs site.
//
// Rewriting the `<br>` to a raw void `<br>` does not survive — Astro's downstream
// raw-HTML pass re-parses it into a `br` element and re-serializes it doubled.
// So this plugin removes the `<br>` entirely: it splits each label element's
// children on the break and wraps each line in a `display:block` <span>, which
// stacks identically but serializes stably as `<span></span>` (no void-element
// ambiguity). Scoped to Mermaid SVGs (id `mermaid…`) so prose is untouched.
function rehypeFixMermaidLineBreaks() {
  const splitOnBr = (children) => {
    const lines = [[]];
    for (const c of children) {
      if (c.type === "element" && c.tagName === "br") lines.push([]);
      else lines.at(-1).push(c);
    }
    return lines.map((line) => ({
      type: "element",
      tagName: "span",
      properties: { style: "display:block" },
      children: line,
    }));
  };
  // Mermaid's block-beta grammar has no accTitle/accDescr, so its SVGs carry no
  // accessible name. Give each one role="img" and a label built from its own
  // panel titles (the nodes classed `ttl`), so a screen reader gets one
  // description instead of 40 loose "start"/"finish" fragments. Block diagrams
  // only; every other Mermaid type already emits <title>/<desc> via acc*.
  const BLOCK_SUMMARY = {
    FS: "Finish-to-Start dependency: B can start once A has finished.",
    SS: "Start-to-Start dependency: B can start once A has started.",
    FF: "Finish-to-Finish dependency: B can finish once A has finished.",
    SF: "Start-to-Finish dependency: B can finish once A has started.",
  };
  const textOf = (n) =>
    n.type === "text" ? n.value : (n.children || []).map(textOf).join("");
  const collectTitles = (n, out) => {
    const cls = n.properties?.className;
    const names = Array.isArray(cls) ? cls : String(cls || "").split(" ");
    if (n.type === "element" && n.tagName === "g" && names.includes("ttl")) {
      out.push(textOf(n).trim());
      return;
    }
    for (const c of n.children || []) collectTitles(c, out);
  };
  const labelBlockSvg = (svg) => {
    const roleDesc =
      svg.properties?.ariaRoleDescription ??
      svg.properties?.ariaRoledescription ??
      svg.properties?.["aria-roledescription"];
    if ([roleDesc].flat().join(" ") !== "block") return;
    const titles = [];
    collectTitles(svg, titles);
    const code = (titles[0] || "").split(/[^A-Z]/)[0];
    const lead = BLOCK_SUMMARY[code] || "Dependency diagram.";
    svg.properties.role = "img";
    svg.properties.ariaLabel =
      `${lead} Task A (the predecessor) is drawn above task B (the successor) with time running left to right, ` +
      `and an arrow joins the two ends the link constrains. Panels: ${titles.join("; ")}.`;
  };
  const walk = (node, inMermaid) => {
    if (!node?.children) return;
    const isMermaidSvg =
      node.type === "element" &&
      node.tagName === "svg" &&
      typeof node.properties?.id === "string" &&
      node.properties.id.startsWith("mermaid");
    if (isMermaidSvg) labelBlockSvg(node);
    const within = inMermaid || isMermaidSvg;
    if (
      within &&
      node.children.some((c) => c.type === "element" && c.tagName === "br")
    ) {
      node.children = splitOnBr(node.children);
      return;
    }
    for (const child of node.children) walk(child, within);
  };
  return (tree) => walk(tree, false);
}

// Documentation versions (starlight-versions). The live tree is always "Next
// (unreleased)"; each entry here is a frozen copy of the docs at a release tag,
// published under /<slug>/ and offered in the header's version selector.
//
// Cut a version BEFORE adding its entry, from the repository root:
//   node scripts/cut-docs-version.mjs v0.4.0 0.4
// then add the entry and commit the generated files. If the entry comes first,
// the plugin copies the CURRENT tree on the next build, which publishes
// unreleased docs under the old version's name. See the release checklist
// (contributing/release.md → "Cut the docs version").
//
// Never edit a frozen version by hand: `cut-docs-version.mjs --check` compares
// each one with its tag.
const versions = [{ slug: "0.4", label: "v0.4" }];

const versionPlugins = [
  starlightVersions({ versions, current: { label: "Next (unreleased)" } }),
];

export default defineConfig({
  site: "https://docs.trueppm.com",
  // Permanent redirects for pages that have been renamed after publication. A
  // published docs URL is a promise — operators bookmark them, and they are cited
  // from `packages/helm/values.yaml` comments that ship inside released charts, so
  // a rename that 404s strands users on a version of the chart we can no longer
  // edit. Astro emits a meta-refresh page per entry in the static build.
  redirects: {
    // One feature (task/risk CSV & Excel import and export) was documented across
    // two drifting pages; merged into features/csv-import-export (#2545).
    "/features/csv-import/": "/features/csv-import-export/",
    // Renamed to lead with Valkey, which is what actually ships (#2555).
    "/administration/redis-ha": "/administration/valkey-ha",
    // The scheduler-library embedding guides moved out of /integration/, which is
    // the URL an operator guesses for product integrations (#3253).
    "/integration/standalone/": "/embedding/standalone/",
    "/integration/django/": "/embedding/django/",
    "/integration/fastapi/": "/embedding/fastapi/",
  },
  // Build-time (SSR) Mermaid rendering (ADR-0198). `rehype-mermaid` renders each
  // ```mermaid fence to a static inline <svg> at build time using a headless
  // Chromium (Playwright) — the browser runs only on the build machine, so the
  // shipped HTML carries zero client-side JavaScript and makes no runtime network
  // fetch. `strategy: "inline-svg"` keeps the SVG nodes in the DOM so the diagram
  // is selectable, accessible, and stylable. Starlight's Expressive Code
  // intentionally ignores the `mermaid` language, leaving the fence for
  // rehype-mermaid to consume.
  //
  // Theme: a single `base` render in the navy/sage brand palette (ADR-0103) for
  // BOTH color modes. Starlight toggles modes via a `data-theme` attribute (not
  // `prefers-color-scheme`), so rehype-mermaid's `dark`/`<picture>` variant,
  // which keys off the OS scheme, would desync from a manual toggle. Every piece
  // of text baked here sits on a filled chip; the unfilled parts (edges,
  // arrowheads, cluster outlines and titles) are re-colored per theme by CSS in
  // src/styles/custom.css, with zero client JS. The neutral line color below is
  // the no-CSS fallback. See ADR-0198 and its amendment.
  // Astro 7 replaced the default `.md` engine with the Sätteri processor, which
  // does NOT run remark/rehype plugins — the top-level `markdown.rehypePlugins`
  // array (astro 6's home for these) is deprecated and silently ignored for `.md`
  // content, which is where every docs-site Mermaid fence lives. Opting the
  // markdown pipeline back to the unified processor via `markdown.processor`
  // restores plugin support (and matches astro 6's unified behavior most
  // closely). See ADR-0198 and the astro 7 upgrade guide (#2258).
  markdown: {
    processor: unified({
      rehypePlugins: [
        [
          rehypeMermaid,
          {
            strategy: "inline-svg",
            mermaidConfig: {
              theme: "base",
              // Render node/edge labels as HTML (foreignObject) rather than SVG
              // <text>. SVG text labels ignore `<br/>` (collapsing multi-line
              // labels to their first line). HTML labels are laid out by the real
              // browser at build time and `<br/>` works. Mermaid only honors
              // htmlLabels when securityLevel is not "strict" (rehype-mermaid's
              // default); "loose" is safe here because the diagram source is
              // trusted repo markdown rendered at build time, never user input at
              // runtime.
              securityLevel: "loose",
              htmlLabels: true,
              flowchart: { htmlLabels: true, useMaxWidth: true },
              // Font choice is a CORRECTNESS constraint, not a style one. Boxes
              // are sized by measuring each label at BUILD time in the headless
              // Chromium (Ubuntu, `mcr.microsoft.com/playwright`), then the SVG
              // ships as fixed-width foreignObjects that a VISITOR's browser
              // repaints. If the build font is narrower than the paint font, every
              // label is clipped at the box edge — the recurring "cut-off words"
              // bug. `system-ui` is the worst possible choice here: it resolves to
              // a narrow Linux face at build but wide San Francisco on a Mac
              // visitor, so labels reliably clipped in production (a same-machine
              // Mac build did not reproduce it — only the cross-machine gap does).
              //
              // Fix: pin an Arial metric stack. The Playwright image ships
              // `fonts-liberation` (Liberation Sans is metric-identical to Arial
              // by design), every desktop OS has Arial, and Linux visitors fall to
              // Liberation — so build-measurement metrics equal paint metrics on
              // EVERY machine. Set at the top level (Mermaid measures with the
              // top-level `fontFamily`, default `arial,sans-serif`) AND mirrored in
              // themeVariables so the painted `.label` CSS resolves the same face.
              fontFamily: "Arial, Helvetica, sans-serif",
              themeVariables: {
                fontFamily: "Arial, Helvetica, sans-serif",
                // Filled sage nodes with white labels.
                primaryColor: "#316F57",
                secondaryColor: "#316F57",
                primaryBorderColor: "#84CBAC",
                primaryTextColor: "#FFFFFF",
                nodeTextColor: "#FFFFFF",
                // Neutral slate: the fallback if the per-theme CSS is absent.
                lineColor: "#6B7585",
                clusterBorder: "#6B7585",
                titleColor: "#6B7585",
                // Subgraph clusters: transparent, so the themed frame shows.
                clusterBkg: "transparent",
                tertiaryColor: "transparent",
                // Edge label chips and notes: filled navy with light text.
                edgeLabelBackground: "#344A72",
                noteBkgColor: "#1B2A4A",
                noteTextColor: "#E9EDF3",
                noteBorderColor: "#66B998",
              },
            },
          },
        ],
        // MUST run after rehype-mermaid: repairs the `<br></br>` double-break the
        // serializer introduces into foreignObject labels (see above).
        rehypeFixMermaidLineBreaks,
      ],
    }),
  },
  integrations: [
    starlight({
      title: "TruePPM",
      tagline: "One data model for waterfall, agile, and hybrid programs.",
      // Brand skin (#5144): the header lockup and the marketing-site link. The
      // lockup is inline SVG in SiteTitle, so Starlight's `logo` stays unset.
      components: {
        SiteTitle: "./src/components/SiteTitle.astro",
        SocialIcons: "./src/components/SocialIcons.astro",
      },
      // Fenced code is the same dark navy panel in both themes, matching
      // trueppm.com. The contrast floor lifts any theme token below 5.5:1.
      expressiveCode: {
        themes: ["github-dark-default"],
        useStarlightDarkModeSwitch: false,
        useStarlightUiThemeColors: false,
        minSyntaxHighlightingColorContrast: 5.5,
        styleOverrides: {
          borderRadius: "9px",
          borderColor: "#2A3A57",
          codeBackground: "#15223C",
          codeFontFamily:
            "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
          codeFontSize: "0.875rem",
          codeLineHeight: "1.7",
          codePaddingBlock: "1rem",
          codePaddingInline: "1.25rem",
          uiFontFamily:
            "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          focusBorder: "#66B998",
          frames: {
            editorBackground: "#15223C",
            terminalBackground: "#15223C",
            editorTabBarBackground: "#0E1626",
            editorTabBarBorderBottomColor: "#2A3A57",
            editorActiveTabBackground: "#15223C",
            editorActiveTabForeground: "#E9EDF3",
            editorActiveTabIndicatorTopColor: "#4FA884",
            terminalTitlebarBackground: "#0E1626",
            terminalTitlebarForeground: "#9BAAC6",
            terminalTitlebarBorderBottomColor: "#2A3A57",
            terminalTitlebarDotsForeground: "#3A4D70",
            terminalTitlebarDotsOpacity: "1",
            inlineButtonForeground: "#9BAAC6",
            inlineButtonBorder: "#3A4D70",
            tooltipSuccessBackground: "#316F57",
            tooltipSuccessForeground: "#FFFFFF",
            frameBoxShadowCssValue: "none",
          },
        },
      },
      social: [
        {
          icon: "gitlab",
          label: "GitLab",
          href: "https://gitlab.com/trueppm/trueppm",
        },
      ],
      editLink: {
        baseUrl:
          "https://gitlab.com/trueppm/trueppm/-/edit/main/packages/website/",
      },
      lastUpdated: true,
      disable404Route: true,
      // Trim the right-hand "On This Page" table of contents to h2 only. The
      // default (h2 + h3) produces a deep, indented column that eats horizontal
      // real estate on wide-content pages; h2-only keeps it a thin scan strip
      // without losing top-level in-page navigation.
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 2 },
      plugins: versionPlugins,
      customCss: ["./src/styles/fonts.css", "./src/styles/custom.css"],
      sidebar: [
        // --- Top-level overview ---
        {
          label: "Overview",
          items: [
            { slug: "overview" },
            { slug: "overview/why-now" },
            { slug: "overview/principles" },
            { slug: "overview/data-model" },
            { slug: "overview/computed-not-guessed" },
            // Evaluation trio: the named comparison, the maintained gap list, and
            // the defect list sit next to each other on purpose — an evaluator who
            // reads one should not have to hunt for the others. The two lists are
            // deliberately separate: what-it-does-not-do is capability absent by
            // plan, known-issues is something built that is wrong or incomplete.
            { slug: "overview/how-it-compares" },
            { slug: "overview/what-it-does-not-do" },
            { slug: "overview/known-issues" },
            { slug: "overview/the-oss-enterprise-line" },
            { slug: "overview/sso-is-not-enterprise" },
            { slug: "overview/team-ownership-not-surveillance" },
            { slug: "overview/how-this-was-built" },
            { slug: "overview/roadmap" },
          ],
        },
        // --- The Story (canonical narrative — lands prospects + evaluators) ---
        {
          label: "The Story",
          items: [{ slug: "the-story" }],
        },
        // --- Getting Started (everyone) ---
        {
          label: "Getting Started",
          items: [
            // Try TruePPM leads: many readers try a hosted demo before they
            // install anything, and that page lists every way in (#5653).
            { slug: "getting-started/try-it", badge: { text: "0.5", variant: "caution" } },
            // Container host setup comes next: a reader with no container
            // experience needs a working `docker compose` before anything
            // below it will run. It documents only shipped, version-agnostic
            // behavior (installing a container engine), so it carries no
            // `documentedFor` and no badge — see docs-declaration-baseline.txt.
            { slug: "getting-started/container-host" },
            // Installation + quickstart follow: they are the verified path today.
            // The 0.4 badges came off these pages when 0.4 tagged (#2908) — the
            // `check-version-status.sh` badge/documentedFor pairing reds if a
            // badge lingers past its version's promotion to Shipped.
            //
            { slug: "getting-started/installation", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/quickstart" },
            { slug: "getting-started/first-run-setup", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/operator-first-30-minutes", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/bring-your-plan-in", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/waterfall-day-one", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/agile-day-one", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/hybrid-setup" },
            { slug: "getting-started/migrating-from-project-online", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/install-on-your-phone", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/sample-projects", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/sample-project-tour", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/evaluation-guide", badge: { text: "0.5", variant: "caution" } },
            { slug: "getting-started/upgrade", badge: { text: "0.5", variant: "caution" } },
          ],
        },
        // --- Persona guides ---
        {
          label: "Guides",
          items: [
            { slug: "guides/project-managers" },
            { slug: "guides/scrum-masters" },
            { slug: "guides/product-owners" },
            { slug: "guides/agile-coaches" },
            { slug: "guides/team-members" },
            { slug: "guides/resource-managers" },
            { slug: "guides/pmo-directors" },
            { slug: "guides/executives" },
          ],
        },
        // --- Administration ---
        {
          label: "Administration",
          items: [
            { slug: "administration/deployment" },
            { slug: "administration/supported-versions" },
            { slug: "administration/topology" },
            { slug: "administration/networking" },
            { slug: "administration/openshift" },
            { slug: "administration/sizing" },
            { slug: "administration/helm-values" },
            { slug: "administration/probes" },
            {
              label: "Configuration",
              collapsed: true,
              items: [
                { slug: "administration/configuration", label: "Overview" },
                { slug: "administration/configuration/advanced" },
                { slug: "administration/configuration/limits" },
                { slug: "administration/configuration/storage-and-networking" },
                { slug: "administration/configuration/logging-and-telemetry" },
              ],
            },
            { slug: "administration/admin-password" },
            { slug: "administration/rbac" },
            { slug: "administration/security" },
            { slug: "administration/secrets" },
            { slug: "administration/project-settings" },
            { slug: "administration/program-settings" },
            { slug: "administration/management-commands" },
            { slug: "administration/configuration-file" },
            { slug: "administration/data-export" },
            { slug: "administration/durability" },
            { slug: "administration/beat-liveness" },
            { slug: "administration/backup-restore" },
            { slug: "administration/valkey-ha" },
            { slug: "administration/dead-letter-alerting" },
            { slug: "administration/system-health" },
            { slug: "administration/troubleshooting" },
            { slug: "administration/diagnostics" },
            { slug: "administration/observability" },
            { slug: "administration/retention" },
            { slug: "administration/forecast-calibration" },
            { slug: "administration/email" },
            { slug: "administration/msproject-configuration" },
            { slug: "administration/workspace-settings" },
            { slug: "administration/workspace-areas" },
            { slug: "administration/single-sign-on" },
            { slug: "administration/audit-log" },
            { slug: "administration/sharing-and-access" },
            { slug: "administration/attachment-policy" },
            { slug: "administration/working-calendars" },
            { slug: "administration/git-event-automation" },
            { slug: "administration/mcp-server" },
          ],
        },
        // --- Feature reference (sub-grouped) ---
        {
          label: "Features",
          items: [
            {
              label: "Foundations",
              collapsed: false,
              items: [
                { slug: "features/unified-data-model" },
                { slug: "features/interface" },
                { slug: "features/metric-vocabulary" },
                { slug: "features/task-classification" },
                { slug: "features/methodology-preset" },
                { slug: "features/view-focus" },
                { slug: "features/timezone-and-date-format" },
                { slug: "features/programs" },
                { slug: "features/program-decisions" },
                { slug: "features/calendars" },
                { slug: "features/resources" },
              ],
            },
            {
              label: "Scheduling",
              collapsed: false,
              items: [
                {
                  label: "Schedule view",
                  collapsed: true,
                  items: [
                    { slug: "features/schedule", label: "Overview" },
                    { slug: "features/schedule/view" },
                    { slug: "features/schedule/dates" },
                    { slug: "features/schedule/editing" },
                    { slug: "features/schedule/sprint-windows" },
                  ],
                },
                { slug: "features/program-schedule" },
                { slug: "features/schedule-toolbar" },
                { slug: "features/calendar-view" },
                { slug: "features/schedule-build-mode" },
                { slug: "features/schedule-placement" },
                { slug: "features/summary-tasks" },
                { slug: "features/subtasks" },
                { slug: "features/recurring-tasks" },
                { slug: "features/baselines" },
                { slug: "features/getting-started-checklist" },
              ],
            },
            {
              label: "Agile",
              collapsed: false,
              items: [
                { slug: "features/product-backlog" },
                {
                  label: "Board",
                  collapsed: true,
                  items: [
                    { slug: "features/board", label: "Overview" },
                    { slug: "features/board-sprint-panel" },
                    { slug: "features/wip-overload" },
                  ],
                },
                { slug: "features/labels" },
                { slug: "features/filtering" },
                { slug: "features/board-sharing" },
                { slug: "features/status-updates" },
                { slug: "features/flow-analytics" },
                { slug: "features/daily-standup" },
                {
                  label: "Sprints",
                  collapsed: true,
                  items: [
                    { slug: "features/sprints", label: "Overview" },
                    { slug: "features/plan-sprint" },
                    { slug: "features/estimation-poker" },
                    { slug: "features/sprint-backlog" },
                    { slug: "features/sprint-burndown" },
                    { slug: "features/sprint-milestone-rollup" },
                    { slug: "features/capacity-preflight" },
                  ],
                },
                {
                  label: "Velocity",
                  collapsed: true,
                  items: [
                    { slug: "features/velocity", label: "Overview" },
                    { slug: "features/velocity-calibration" },
                  ],
                },
                { slug: "features/retrospective" },
                { slug: "features/my-work" },
                { slug: "features/timesheet" },
                { slug: "features/multi-team-lens" },
              ],
            },
            {
              label: "Reporting & Risk",
              collapsed: false,
              items: [
                { slug: "features/burn-charts" },
                { slug: "features/risk-register" },
                {
                  label: "Monte Carlo",
                  collapsed: true,
                  items: [
                    { slug: "features/monte-carlo", label: "Overview" },
                    { slug: "features/monte-carlo-method" },
                  ],
                },
                { slug: "features/project-overview" },
                { slug: "features/cost-model" },
              ],
            },
            {
              label: "Collaboration",
              collapsed: false,
              items: [
                { slug: "features/real-time" },
                { slug: "features/task-collaboration" },
                { slug: "features/notifications" },
                { slug: "features/decisions" },
                { slug: "features/change-history" },
                { slug: "features/project-activity" },
                { slug: "features/assets" },
                { slug: "features/offline-sync" },
                { slug: "features/agent-oversight" },
                { slug: "features/project-templates" },
                { slug: "features/msproject-import-export" },
                { slug: "features/csv-import-export" },
              ],
            },
            {
              label: "Settings",
              collapsed: false,
              items: [
                { slug: "features/settings/project-members" },
                { slug: "features/settings/project-team" },
                { slug: "features/settings/signal-privacy" },
                { slug: "features/settings/project-notifications" },
                { slug: "features/settings/program-rollup" },
                { slug: "features/settings/program-risk-policy" },
              ],
            },
          ],
        },
        // --- Integrations (#3253) ---
        // Every surface TruePPM connects to, gathered in one findable group instead of
        // scattered through Collaboration. The index states direction and ownership per
        // surface. The operator-side pages (Git-event automation, SSO, MCP server
        // operation) stay under Administration and are linked from the index.
        {
          label: "Integrations",
          items: [
            { slug: "integrations", label: "Overview" },
            { slug: "features/connected-accounts" },
            { slug: "features/webhooks" },
            { slug: "features/inbound-task-sync" },
            { slug: "features/personal-access-tokens" },
            {
              label: "MCP",
              collapsed: true,
              items: [
                { slug: "features/mcp-server" },
                { slug: "features/mcp-connect" },
              ],
            },
            { slug: "features/jira-import" },
          ],
        },
        // --- API ---
        {
          label: "API",
          items: [
            { slug: "api/getting-started" },
            {
              label: "API reference",
              collapsed: true,
              items: [
                { slug: "api/reference", label: "Overview" },
                { slug: "api/reference/authentication" },
                { slug: "api/reference/projects" },
                { slug: "api/reference/programs" },
                { slug: "api/reference/tasks" },
                { slug: "api/reference/scheduling" },
                { slug: "api/reference/sprints" },
                { slug: "api/reference/resources" },
                { slug: "api/reference/templates" },
                { slug: "api/reference/collaboration" },
              ],
            },
            { slug: "api/errors" },
            { slug: "api/stability" },
            { slug: "api/websockets" },
            { slug: "api/idempotency" },
          ],
        },
        // --- Scheduler Library (standalone PyPI package, embedded in your own app) ---
        // Lived at /integration/ until #3253, which gave that URL's obvious meaning
        // to product integrations; the old paths redirect.
        {
          label: "Scheduler Library",
          items: [
            { slug: "features/scheduler" },
            { slug: "features/scheduler-conventions" },
            { slug: "embedding/standalone" },
            { slug: "embedding/critical-path-method-python" },
            { slug: "embedding/monte-carlo-schedule-risk-python" },
            { slug: "embedding/pert-estimate-python" },
            { slug: "embedding/notebooks" },
            { slug: "embedding/scheduler-guide" },
            { slug: "embedding/scheduler-reference" },
            { slug: "embedding/monte-carlo-samples" },
            { slug: "embedding/cost-percentiles" },
            { slug: "embedding/milestone-percentiles" },
            { slug: "embedding/graph-export" },
            { slug: "embedding/scheduler-performance" },
            { slug: "embedding/django" },
            { slug: "embedding/fastapi" },
            { slug: "embedding/upgrade-from-0-4" },
          ],
        },
        // --- Architecture (evaluators + contributors) ---
        // ADRs are not mirrored here — they live at docs/adr/ in the monorepo.
        // The decisions page links out to the canonical location to avoid drift.
        {
          label: "Architecture",
          items: [
            { slug: "architecture/overview" },
            { slug: "architecture/ai-native" },
            { slug: "architecture/rbac" },
            { slug: "architecture/auth" },
            { slug: "architecture/offline-sync" },
            { slug: "architecture/scheduler-conformance" },
            { slug: "architecture/scheduler-correctness-ledger" },
            { slug: "architecture/testing-another-implementation" },
            { slug: "architecture/broadcast-pipeline" },
            { slug: "architecture/decisions" },
            { slug: "architecture/websocket-events" },
            { slug: "architecture/external-task-sources" },
            { slug: "architecture/seed-data-schema" },
            { slug: "architecture/extension-points" },
          ],
        },
        // --- Contributing ---
        {
          label: "Contributing",
          items: [
            { slug: "contributing/guide" },
            { slug: "contributing/testing" },
            { slug: "contributing/ci-images" },
            { slug: "contributing/release" },
          ],
        },
        // --- About ---
        {
          label: "About",
          items: [{ slug: "about" }, { slug: "license" }],
        },
      ],
    }),
  ],
});
