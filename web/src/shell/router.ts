import { createHashHistory, createRootRoute, createRoute, createRouter, redirect } from '@tanstack/react-router';
import { getBridge } from '../bridge';
import { ErrorPage } from './ErrorPage';
import { reportPageException } from './pageException';
import { Layout } from './Layout';
import { setNavRouter } from './nav';
import { NotFound } from './Placeholder';
import { pageRoutes } from './registry';

export function createAppRouter() {
  const root = createRootRoute({ component: Layout, notFoundComponent: NotFound });
  const index = createRoute({
    getParentRoute: () => root,
    path: '/',
    beforeLoad: () => {
      throw redirect({ to: `/${pageRoutes[0]!.id}` });
    },
  });
  const pages = pageRoutes.map((r) =>
    createRoute({
      getParentRoute: () => root,
      path: `/${r.id}`,
      component: r.component,
    }),
  );
  const router = createRouter({
    routeTree: root.addChildren([index, ...pages]),
    history: createHashHistory(),
    defaultErrorComponent: ErrorPage,
    // The hash is the route.
    defaultOnCatch: (error, info) => reportPageException(error, info.componentStack, window.location.hash.slice(1)),
  });
  setNavRouter(router);
  // The native main window sends later entry points here; the first one arrives as the URL fragment.
  getBridge().window.onRoute((route) => void router.history.push(route));
  return router;
}
