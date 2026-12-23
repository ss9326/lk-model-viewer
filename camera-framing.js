// model-viewer computes the initial bounding sphere before our fork applies
// its automatic bottom camera target. Refresh after that target has settled.
export async function reframeLoadedAsset(viewer, isCurrent) {
    await viewer.updateComplete;
    if (!isCurrent()) return false;
    await viewer.updateFraming();
    if (!isCurrent()) return false;
    viewer.jumpCameraToGoal();
    return true;
}
