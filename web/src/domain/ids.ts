/** The desktop's cards, and links made before `/work`, name work as `job:<id>` or `task:<id>`; `/work` names it by the bare id. Also reads a landing name (`task-job:<id>`). */
export const bareWorkId = (id: string): string => id.replace(/^(task-)?(?:job|task):/, '$1');
