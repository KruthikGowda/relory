/** Read-only dumb HTTPS Git. No config, hooks, refs mutation, alternates or arbitrary files. */
export function nativePackageAsset(raw: string) {
  return (
    /^\/plugins\/relory-native-\d+\.\d+\.\d+\.git\/(?:HEAD|info\/refs(?:\?service=git-upload-pack)?|objects\/info\/packs|objects\/[a-f0-9]{2}\/[a-f0-9]{38}|objects\/pack\/pack-[a-f0-9]{40}\.(?:pack|idx))$/.test(
      raw,
    ) || /^\/plugins\/relory-native-\d+\.\d+\.\d+\.git\.release\.json$/.test(raw)
  );
}
