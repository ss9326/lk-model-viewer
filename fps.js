// Sample actual rendered-frame counts rather than requestAnimationFrame callbacks.
// A missing/reset counter starts a new measurement window.
export function createFpsSampler() {
    let previousCount = null;
    let previousTime;
    return (renderCount, now) => {
        const valid = Number.isFinite(renderCount) && Number.isFinite(now);
        const fps = valid && previousCount !== null &&
            renderCount >= previousCount && now > previousTime
            ? Math.round(1000 * (renderCount - previousCount) / (now - previousTime))
            : null;
        previousCount = valid ? renderCount : null;
        previousTime = now;
        return fps;
    };
}
