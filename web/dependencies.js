// The Dependencies tab: the graph of every spec. Read-only; dependencies are set in each spec.

import { drawDependencyGraph } from './dependency-graph.js';
import { createTab } from './tab.js';

const HELP =
  'Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it.';

export function createDependencies(deps) {
  const { el } = deps;
  const tab = createTab(deps, {
    name: 'dependencies',
    areas: ['dependencies'],
    url: () => '/api/areas/dependencies',
    draw(data, ui) {
      let graph = el('p', { class: 'empty' }, data.empty);
      if (data.nodes.length > 0) {
        graph = drawDependencyGraph(data.nodes, data.edges, { keyPrefix: 'dependencies_graph|', open: (id) => tab.act('dependencies_graph', '', 'spec.open', { id }) });
        graph.dataset.place = 'app|dependencies_graph|';
      }
      return ui.column(ui.text(HELP, 'caption'), graph);
    },
  });
  return tab;
}
