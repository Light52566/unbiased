import { fireEvent, render, screen } from '@testing-library/react-native';

import { BiasMeter, describeBiasMeter, localize } from './BiasMeter';
import { biasMeterStrings, getBiasMeterStrings } from './biasMeterStrings';

const colors = {
  track: '#eee',
  band: '#bcd',
  marker: '#036',
  text: '#000',
  textMuted: '#555',
  border: '#ccc',
};

const economic = {
  name: { en: 'Economic', tr: 'Ekonomik' },
  negativePole: { en: 'Left', tr: 'Sol' },
  positivePole: { en: 'Right', tr: 'Sağ' },
};

const government = {
  name: { en: 'Government alignment', tr: 'Hükümete yakınlık' },
  negativePole: { en: 'Opposition', tr: 'Muhalefet' },
  positivePole: { en: 'Government-aligned', tr: 'Hükümete yakın' },
};

describe('BiasMeter', () => {
  it('renders a calibrated score with its band (snapshot, en)', async () => {
    await render(
      <BiasMeter
        axis={economic}
        value={0.4}
        band={{ low: 0.2, high: 0.6 }}
        calibrated
        locale="en"
        colors={colors}
      />,
    );

    expect(screen.toJSON()).toMatchSnapshot();
    expect(screen.getByText('Left')).toBeTruthy();
    expect(screen.getByText('Right')).toBeTruthy();
    expect(screen.queryByText('Uncalibrated')).toBeNull();
  });

  // On web it is role="img" (apps/app a11y-axe.web.test.tsx); the apps keep "text".
  it('is one text element for screen readers in the apps', async () => {
    await render(<BiasMeter axis={economic} value={0.4} calibrated locale="tr" colors={colors} />);
    expect(screen.getByTestId('bias-meter').props.accessibilityRole).toBe('text');
  });

  it('renders an uncalibrated score in Turkish (snapshot, tr)', async () => {
    await render(
      <BiasMeter
        axis={government}
        value={0.55}
        band={{ low: 0.3, high: 0.8 }}
        calibrated={false}
        locale="tr"
        colors={colors}
      />,
    );

    expect(screen.toJSON()).toMatchSnapshot();
    expect(screen.getByText('Muhalefet')).toBeTruthy();
    expect(screen.getByText('Hükümete yakın')).toBeTruthy();
    expect(screen.getByText('Kalibre edilmedi')).toBeTruthy();
    expect(screen.getByTestId('bias-meter-marker')).toHaveStyle({
      backgroundColor: 'transparent',
    });
  });

  it('renders a relative band that straddles the centre (snapshot, tr)', async () => {
    await render(
      <BiasMeter
        axis={government}
        value={0.55}
        band={{ low: 0.3, high: 0.8 }}
        calibrated
        reference={{ value: 0.35, label: 'Türkiye ortalaması' }}
        defaultMode="relative"
        locale="tr"
        colors={colors}
      />,
    );

    expect(screen.toJSON()).toMatchSnapshot();
    expect(screen.getByTestId('bias-meter-band')).toHaveStyle({ left: '47.5%', width: '25%' });
  });

  it('exposes one accessible label that reads correctly in English', async () => {
    await render(
      <BiasMeter
        axis={economic}
        value={-0.4}
        band={{ low: -0.6, high: 0 }}
        calibrated
        locale="en"
        colors={colors}
      />,
    );

    expect(
      screen.getByLabelText(
        'Economic: 0.40 toward Left. Likely range: 0.60 toward Left to centre.',
      ),
    ).toBeTruthy();
  });

  it('exposes one accessible label that reads correctly in Turkish', async () => {
    await render(
      <BiasMeter axis={government} value={0.55} calibrated={false} locale="tr" colors={colors} />,
    );

    expect(
      screen.getByLabelText(
        'Hükümete yakınlık: Hükümete yakın yönünde 0,55. Kalibre edilmedi. ' +
          'Bu ülke ve dil için henüz etiketli haberlerle doğrulanmadı.',
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId('bias-meter-band')).toBeNull();
  });

  it('places the marker and band on the track', async () => {
    await render(
      <BiasMeter
        axis={economic}
        value={0.5}
        band={{ low: 0, high: 1 }}
        calibrated
        locale="en"
        colors={colors}
      />,
    );

    expect(screen.getByTestId('bias-meter-marker')).toHaveStyle({ left: '75%' });
    expect(screen.getByTestId('bias-meter-band')).toHaveStyle({ left: '50%', width: '50%' });
  });

  it('hides the scale toggle without a reference point', async () => {
    await render(<BiasMeter axis={economic} value={0} calibrated locale="en" colors={colors} />);

    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.getByLabelText('Economic: centre.')).toBeTruthy();
  });

  it('switches between global and relative scales', async () => {
    const onModeChange = jest.fn();
    await render(
      <BiasMeter
        axis={government}
        value={0.55}
        calibrated
        reference={{ value: 0.35, label: 'Türkiye ortalaması' }}
        onModeChange={onModeChange}
        locale="tr"
        colors={colors}
      />,
    );

    const global = screen.getByRole('radio', { name: 'Küresel' });
    const relative = screen.getByRole('radio', { name: 'Göreli' });
    expect(global).toBeChecked();
    expect(screen.getByTestId('bias-meter-marker')).toHaveStyle({ left: '77.5%' });

    await fireEvent.press(relative);

    expect(onModeChange).toHaveBeenCalledWith('relative');
    expect(screen.getByRole('radio', { name: 'Göreli' })).toBeChecked();
    expect(screen.getByTestId('bias-meter-marker')).toHaveStyle({ left: '60%' });
    expect(
      screen.getByLabelText(
        'Hükümete yakınlık: Hükümete yakın yönünde 0,20. ' +
          'Türkiye ortalaması ile karşılaştırıldığında.',
      ),
    ).toBeTruthy();
  });
});

describe('describeBiasMeter', () => {
  it('clamps relative positions to the axis', () => {
    expect(
      describeBiasMeter({
        axis: economic,
        value: -0.9,
        calibrated: true,
        reference: { value: 0.5, label: 'the US average' },
        locale: 'en',
        mode: 'relative',
        strings: biasMeterStrings.en,
      }),
    ).toBe('Economic: 1.00 toward Left. Compared with the US average.');
  });

  it('says when a relative band straddles the centre (en)', () => {
    expect(
      describeBiasMeter({
        axis: economic,
        value: 0.3,
        band: { low: 0.1, high: 0.4 },
        calibrated: true,
        reference: { value: 0.3, label: 'the US average' },
        locale: 'en',
        mode: 'relative',
        strings: biasMeterStrings.en,
      }),
    ).toBe(
      'Economic: centre. Likely range: across the centre, from 0.20 toward Left to 0.10 toward Right. ' +
        'Compared with the US average.',
    );
  });

  it('says when a relative band straddles the centre (tr)', () => {
    expect(
      describeBiasMeter({
        axis: government,
        value: 0.55,
        band: { low: 0.3, high: 0.8 },
        calibrated: true,
        reference: { value: 0.35, label: 'Türkiye ortalaması' },
        locale: 'tr',
        mode: 'relative',
        strings: biasMeterStrings.tr,
      }),
    ).toBe(
      'Hükümete yakınlık: Hükümete yakın yönünde 0,20. ' +
        'Olası aralık: merkezin iki yanında, Muhalefet yönünde 0,05 ile Hükümete yakın yönünde 0,45 arası. ' +
        'Türkiye ortalaması ile karşılaştırıldığında.',
    );
  });

  it('keeps the plain band wording when one end sits on the centre', () => {
    expect(
      describeBiasMeter({
        axis: economic,
        value: 0.6,
        band: { low: 0.5, high: 0.7 },
        calibrated: true,
        reference: { value: 0.5, label: 'the US average' },
        locale: 'en',
        mode: 'relative',
        strings: biasMeterStrings.en,
      }),
    ).toBe(
      'Economic: 0.10 toward Right. Likely range: centre to 0.20 toward Right. ' +
        'Compared with the US average.',
    );
  });

  it('speaks a band given with low > high in ascending order', () => {
    expect(
      describeBiasMeter({
        axis: economic,
        value: -0.4,
        band: { low: 0, high: -0.6 },
        calibrated: true,
        locale: 'en',
        mode: 'global',
        strings: biasMeterStrings.en,
      }),
    ).toBe('Economic: 0.40 toward Left. Likely range: 0.60 toward Left to centre.');
  });
});

describe('localize and getBiasMeterStrings', () => {
  it('falls back from region to language to English', () => {
    expect(localize(economic.name, 'tr-TR')).toBe('Ekonomik');
    expect(localize(economic.name, 'de')).toBe('Economic');
    expect(getBiasMeterStrings('tr-TR')).toBe(biasMeterStrings.tr);
    expect(getBiasMeterStrings('de')).toBe(biasMeterStrings.en);
  });

  it('falls back to the first available label when neither the locale nor English exists', async () => {
    expect(localize({ tr: 'Sol' }, 'de')).toBe('Sol');

    await render(
      <BiasMeter
        axis={{
          name: { tr: 'Ekonomik' },
          negativePole: { tr: 'Sol' },
          positivePole: { tr: 'Sağ' },
        }}
        value={-0.4}
        calibrated
        locale="de"
        colors={colors}
      />,
    );

    expect(screen.getByText('Ekonomik')).toBeTruthy();
    expect(screen.getByText('Sol')).toBeTruthy();
    expect(screen.getByText('Sağ')).toBeTruthy();
    // `de` has no built-in strings (English is used) but formats numbers the German way.
    expect(screen.getByLabelText('Ekonomik: 0,40 toward Sol.')).toBeTruthy();
  });
});
