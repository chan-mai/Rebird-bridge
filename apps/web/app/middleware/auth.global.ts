const publicPaths = new Set(['/sign-in', '/recover']);

export default defineNuxtRouteMiddleware(async to => {
	const { data } = await useAuthClient().getSession();
	const signedIn = data !== null;
	if (!signedIn && !publicPaths.has(to.path)) return navigateTo('/sign-in');
	if (signedIn && publicPaths.has(to.path)) return navigateTo('/');
});
