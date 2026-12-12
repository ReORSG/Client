export async function openPackageScratch(create = false) {
  let directory = await navigator.storage.getDirectory();
  for (const part of ["cache", "temp", "distribution_packages"]) {
    directory = await directory.getDirectoryHandle(part, {create});
  }
  return directory;
}

export async function openPackageStage(name) {
  if (typeof name !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name))
    throw new Error("Invalid package staging identifier");
  return (await openPackageScratch()).getDirectoryHandle(name);
}
