export function isMainnetCardCheckoutUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;

  try {
    const url = new URL(value);
    return (
      url.href === value &&
      url.origin === "https://checkout.stripe.com" &&
      !url.username &&
      !url.password &&
      /^\/[cg]\/pay\/cs_live_[a-zA-Z0-9]+$/.test(url.pathname) &&
      url.hash.length > 1
    );
  } catch {
    return false;
  }
}
