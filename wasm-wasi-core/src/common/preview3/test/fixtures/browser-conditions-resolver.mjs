const SHIM_PACKAGES = ['@bytecodealliance/preview2-shim', '@bytecodealliance/preview3-shim'];

export async function resolve(specifier, context, nextResolve) {
	if (SHIM_PACKAGES.some(name => specifier === name || specifier.startsWith(`${name}/`))) {
		const conditions = context.conditions.filter(condition => condition !== 'node');
		conditions.push('browser');
		return nextResolve(specifier, { ...context, conditions });
	}
	return nextResolve(specifier, context);
}
