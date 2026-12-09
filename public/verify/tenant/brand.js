// Optional chrome for this install. The file verifier works with the static
// SignuDoc branding if settings cannot be read.
async function applyBrand() {
  const response = await fetch("/api/brand/public", {
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok) return;
  const brand = await response.json();
  if (typeof brand.productName !== "string" || !brand.productName) return;

  const byId = (id) => document.getElementById(id);
  const home = byId("brand");
  const name = byId("brand-name");
  const network = byId("brand-network");
  const appName = brand.appName || brand.productName;
  const identity = brand.network ? `${appName} · ${brand.network}` : appName;
  home.setAttribute("aria-label", identity);
  name.textContent = appName;
  if (brand.network) {
    network.textContent = brand.network;
    network.hidden = false;
  }
  byId("copyright").textContent = brand.copyright;
  document.title = `Verify a signed agreement · ${identity}`;

  for (const property of [
    "--accent",
    "--accent-hover",
    "--accent-ink",
    "--accent-soft",
    "--accent-softer",
  ]) {
    const color = brand.colors?.[property];
    if (/^#[a-f0-9]{6}$/i.test(color))
      document.documentElement.style.setProperty(property, color);
  }

  if (brand.logoUrl && !brand.appName) {
    const url = new URL(brand.logoUrl, location.href);
    if (url.origin === location.origin && url.pathname === "/api/brand/logo") {
      const logo = new Image();
      logo.alt = "";
      logo.className = "install-logo";
      logo.addEventListener(
        "load",
        () => {
          byId("brand-mark").remove();
          name.replaceWith(logo);
        },
        { once: true },
      );
      logo.src = url.href;
    }
  }

  const footer = byId("footer-links");
  const links = [];
  for (const item of brand.footerLinks) {
    const url = new URL(item.href, location.href);
    if (!["http:", "https:"].includes(url.protocol)) continue;
    const link = document.createElement("a");
    link.href = url.href;
    link.textContent = item.label;
    if (item.external) {
      link.target = "_blank";
      link.rel = "noreferrer";
    }
    links.push(link);
  }
  footer.replaceChildren(...links);
  const powered = byId("powered-by");
  if (brand.poweredBy) {
    const url = new URL(brand.poweredBy.href);
    if (url.protocol === "https:") {
      powered.href = url.href;
      powered.textContent = brand.poweredBy.label;
      powered.hidden = false;
    }
  }
}

applyBrand().catch(() => {
  /* The standalone defaults are already on screen. */
});
