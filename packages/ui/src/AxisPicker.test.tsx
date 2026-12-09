import { fireEvent, render, screen } from '@testing-library/react-native';
import type { Axis, AxisId } from '@unbiased/shared';

import { AxisPicker, toggleAxis } from './AxisPicker';

const colors = {
  surface: '#fff',
  text: '#000',
  textMuted: '#555',
  border: '#ddd',
  primary: '#24d',
};

const axes: Pick<Axis, 'id' | 'name' | 'description'>[] = [
  {
    id: 'economic' as const,
    name: { en: 'Economic', tr: 'Ekonomik' },
    description: { en: 'Markets and redistribution.', tr: 'Piyasalar ve yeniden dağıtım.' },
  },
  {
    id: 'social' as const,
    name: { en: 'Social', tr: 'Toplumsal' },
    description: { en: 'Freedom versus authority.', tr: 'Özgürlük ve otorite.' },
  },
  {
    id: 'government_alignment' as const,
    name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
    description: { en: 'Closeness to the government line.' },
  },
];

describe('AxisPicker', () => {
  it('lists every axis in the UI language with its checked state', async () => {
    await render(
      <AxisPicker
        axes={axes}
        selected={['social']}
        onChange={jest.fn()}
        locale="tr"
        colors={colors}
      />,
    );

    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(3);
    expect(screen.getByText('Ekonomik')).toBeTruthy();
    expect(screen.getByText('Piyasalar ve yeniden dağıtım.')).toBeTruthy();
    // No Turkish description: falls back to English.
    expect(screen.getByText('Closeness to the government line.')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Toplumsal' }).props.accessibilityState).toEqual({
      checked: true,
    });
    expect(screen.getByRole('checkbox', { name: 'Ekonomik' }).props.accessibilityState).toEqual({
      checked: false,
    });
  });

  it('reports the new selection when an axis is tapped', async () => {
    const onChange = jest.fn();
    await render(
      <AxisPicker
        axes={axes}
        selected={['government_alignment']}
        onChange={onChange}
        locale="en"
        colors={colors}
      />,
    );

    await fireEvent.press(screen.getByRole('checkbox', { name: 'Economic' }));
    expect(onChange).toHaveBeenLastCalledWith(['economic', 'government_alignment']);

    await fireEvent.press(screen.getByRole('checkbox', { name: 'Government alignment' }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});

describe('toggleAxis', () => {
  it('flips one axis and keeps the order of the axes', () => {
    const selected: AxisId[] = ['government_alignment'];
    expect(toggleAxis(axes, selected, 'economic')).toEqual(['economic', 'government_alignment']);
    expect(toggleAxis(axes, ['economic', 'social'], 'social')).toEqual(['economic']);
  });
});
