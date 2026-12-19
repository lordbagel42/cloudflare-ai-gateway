export function scalarHtml(): string {
  const configuration = JSON.stringify({
    theme: "deepSpace",
    darkMode: true,
    forceDarkModeState: "dark",
    layout: "modern",
    hideDarkModeToggle: true,
    customCss:
      ".scalar-app { --scalar-font: Geist, ui-sans-serif, system-ui, sans-serif; }",
  }).replace(/'/g, "&#39;");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>AI Gateway API Reference</title>
    <meta name="color-scheme" content="dark" />
    <style>
      html, body { margin: 0; background: #090b10; color: #e6e8ee; font-family: ui-sans-serif, system-ui, sans-serif; }
      .loading { display: flex; min-height: 100vh; align-items: center; justify-content: center; color: #8b93a7; font-size: 14px; }
    </style>
  </head>
  <body>
    <div id="fallback" class="loading">Loading API reference…</div>
    <script id="api-reference" data-url="/openapi.json" data-configuration='${configuration}'></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0" onerror="document.getElementById('fallback').innerHTML = 'Could not load Scalar. The OpenAPI spec is available at <a style=&quot;color:#7dd3fc&quot; href=&quot;/openapi.json&quot;>/openapi.json</a>.'"></script>
    <script>
      const forceDark = () => {
        if (!document.body.classList.contains("dark-mode")) {
          document.body.classList.remove("light-mode");
          document.body.classList.add("dark-mode");
        }
      };
      new MutationObserver(forceDark).observe(document.body, { attributes: true, attributeFilter: ["class"] });
      forceDark();
      const forceTimer = setInterval(forceDark, 200);
      setTimeout(() => clearInterval(forceTimer), 5000);
      const fallback = document.getElementById("fallback");
      const timer = setInterval(() => {
        if (document.querySelector(".scalar-app")) {
          clearInterval(timer);
          if (fallback) fallback.remove();
        }
      }, 100);
      setTimeout(() => clearInterval(timer), 10000);
    </script>
  </body>
</html>`;
}
