import template from './cansub-signals.json';
import skillTemplate from '../../skills/create-grafana-cansub-dashboards/assets/template.json';

// The dashboard skill builds every dashboard from its copy of the template.
describe('dashboard skill template', () => {
  it('matches the plugin template', () => {
    expect(skillTemplate).toEqual(template);
  });
});
