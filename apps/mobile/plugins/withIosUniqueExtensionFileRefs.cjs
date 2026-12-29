const { withXcodeProject } = require("expo/config-plugins");

/**
 * Both `expo-sharing` and `expo-widgets` add a group-relative `Info.plist`
 * via the `xcode` package, which deduplicates `PBXFileReference` by relative
 * path and puts the same UUID into two `PBXGroup`s. Xcode 27+ rejects a
 * project whose `PBXFileReference` appears in more than one `PBXGroup`.
 *
 * Register this plugin BEFORE `expo-sharing` and `expo-widgets` so its
 * `withXcodeProject` mod runs last and clones any shared `PBXFileReference`.
 */
module.exports = function withIosUniqueExtensionFileRefs(config) {
  return withXcodeProject(config, (nextConfig) => {
    const project = nextConfig.modResults;
    const objects = project.hash?.project?.objects;
    const groups = objects?.PBXGroup;
    const fileRefs = objects?.PBXFileReference;
    if (!groups || !fileRefs) {
      return nextConfig;
    }

    const seenFileRefUuids = new Set();

    for (const [groupKey, group] of Object.entries(groups)) {
      if (groupKey.endsWith("_comment") || !group || !Array.isArray(group.children)) {
        continue;
      }

      for (const child of group.children) {
        const uuid = child?.value;
        if (!uuid || !fileRefs[uuid]) {
          continue;
        }
        if (!seenFileRefUuids.has(uuid)) {
          seenFileRefUuids.add(uuid);
          continue;
        }

        const clonedUuid = project.generateUuid();
        fileRefs[clonedUuid] = { ...fileRefs[uuid] };
        const originalComment = fileRefs[`${uuid}_comment`];
        if (originalComment !== undefined) {
          fileRefs[`${clonedUuid}_comment`] = originalComment;
        }
        child.value = clonedUuid;
        seenFileRefUuids.add(clonedUuid);
      }
    }

    return nextConfig;
  });
};
