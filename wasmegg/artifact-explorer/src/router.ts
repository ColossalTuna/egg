import { createRouter, createWebHashHistory } from 'vue-router';

import Main from '@/views/Main.vue';
import Mission from '@/views/Mission.vue';
import Artifact from '@/views/Artifact.vue';

const router = createRouter({
  routes: [
    {
      name: 'home',
      path: '/',
      component: Main,
      props: true,
      children: [
        {
          name: 'mission',
          path: 'mission/:missionId/',
          components: {
            mission: Mission,
          },
          props: true,
        },
        {
          name: 'artifact',
          path: 'artifact/:artifactId/',
          components: {
            artifact: Artifact,
          },
          props: true,
        },
      ],
    },
    // Only for opening shared and bookmarked links: Main reads the ids into the store and redirects to `/`. `Share`
    // writes links in this shape.
    {
      name: 'tank',
      path: '/tank/:tankPlannerArtifactId/',
      component: Main,
      props: true,
    },
    {
      path: '/:catchAll(.*)',
      redirect: '/',
    },
  ],
  history: createWebHashHistory(),
  scrollBehavior() {
    // always scroll to top
    return { top: 0 };
  },
});

export default router;
