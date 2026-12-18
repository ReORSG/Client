export function fixedBuildScope(address = globalThis.location?.href) {
  if (!address) return null;
  const url = new URL(address);
  if (!/\/builds\/[1-9][0-9]{0,14}\/(?:index\.html)?$/.test(url.pathname)) return null;
  return new URL("../../", url);
}

export function distributionBaseUrl(address = globalThis.location?.href) {
  return fixedBuildScope(address)?.href ?? address;
}

export function bootstrapRecoveryUrl(address = globalThis.location?.href, repair = "build") {
  const url = new URL("./", distributionBaseUrl(address));
  url.searchParams.set("repair", repair);
  return url;
}
