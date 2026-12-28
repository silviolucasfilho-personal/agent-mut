// The Insights tab: the period picker, which is the window's own, then the sections and the steps-per-day chart, or one
// sentence for an empty period.

import { createTab } from './tab.js';

/** `deps.diagram(source, label)` draws a Mermaid diagram; `showSteps(filter)` sets the filter of the Steps tab. */
export function createInsights({ diagram, showSteps, ...deps }) {
  const { view } = deps;
  const tab = createTab(deps, {
    name: 'insights',
    areas: ['insights'],
    url: () => {
      const { period = '' } = view.part('insights');
      return `/api/areas/insights${period ? `?period=${encodeURIComponent(period)}` : ''}`;
    },
    draw(data, ui) {
      const sections = data.sections.map((section, at) =>
        ui.column(
          ui.text(section.title, 'h4'),
          ui.column(
            ...section.lines.map((line, index) => {
              const focus = section.focus[index];
              const show = () => {
                showSteps(focus);
                // As the button of the app surface: the status line says that the filter is set.
                tab.act('insights_steps', `${at}.${index}`, 'steps.focus', focus);
              };
              return ui.row('center', ui.plain(line), ...(focus ? [ui.button('insights_steps', 'Show steps', show, { variant: 'borderless', item: `${at}.${index}` })] : []));
            }),
          ),
          ui.column(
            ...section.links.map((link) =>
              // A spec may be listed by more than one section: the item names the section too.
              ui.button('insights_link', link.text, () => tab.act('insights_link', `${at}.${link.id}`, 'spec.open', { id: link.id }), { variant: 'borderless', item: `${at}.${link.id}`, plain: true }),
            ),
          ),
          ui.column(...section.charts.map((source) => diagram(source, 'Steps per day'))),
        ),
      );
      return ui.column(
        ui.chips('insights_period', 'Period', data.periods, view.part('insights').period || data.period, (period) => tab.changed({ period })),
        ui.plain(data.empty),
        ui.column(...sections),
      );
    },
  });
  return tab;
}
