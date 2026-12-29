// Disabled surface nodes contribute zero radiance. All authored Mix nodes and
// factors are evaluated normally, including nested and angle-dependent mixes.
const surfaces = ['Transparent', 'Glass', 'Glossy', 'Emission'];

export function isBsdfDisabled(plan, diagnostics, node) {
    return !!(plan.glass || plan.transparent) && surfaces.includes(node.type) &&
        !!diagnostics?.disabledBsdfs?.includes(node.type);
}

export function isBsdfDiagnostic(plan, diagnostics = {}) {
    return plan.order.some(node => isBsdfDisabled(plan, diagnostics, node));
}

// Pure filters always multiply RGB; the mode switch applies to mixed glass graphs.
export function transparentMode(plan, diagnostics = {}) {
    if (plan.pureTransparent) return 'multiply';
    if (!plan.transparent || diagnostics.disabledBsdfs?.includes('Transparent')) return 'volume';
    return ['native', 'dithered'].includes(diagnostics.transparentMode) ? diagnostics.transparentMode : 'volume';
}
