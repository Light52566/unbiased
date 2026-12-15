import type { Axis, AxisId } from '@unbiased/shared';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { localize } from './BiasMeter';

export interface AxisPickerColors {
  surface: string;
  text: string;
  textMuted: string;
  border: string;
  primary: string;
}

export interface AxisPickerProps {
  /** Axes to offer, in display order (as `GET /axes` returns them). */
  axes: readonly Pick<Axis, 'id' | 'name' | 'description'>[];
  /** Axes switched on. */
  selected: readonly AxisId[];
  /** Called with the new selection, kept in the order of `axes`. */
  onChange: (selected: AxisId[]) => void;
  /** UI locale, e.g. `en` or `tr`; picks the axis names and descriptions. */
  locale: string;
  colors: AxisPickerColors;
}

/** `selected` with `id` flipped, in the order of `axes`. */
export function toggleAxis(
  axes: readonly Pick<Axis, 'id'>[],
  selected: readonly AxisId[],
  id: AxisId,
): AxisId[] {
  const on = new Set(selected);
  if (on.has(id)) on.delete(id);
  else on.add(id);
  return axes.map((axis) => axis.id).filter((axisId) => on.has(axisId));
}

/**
 * A checkbox per bias axis, with its localized name and description, so readers choose
 * which axes story cards show. Holds no UI strings of its own: the axis texts come from
 * the API and the heading from the app.
 */
export function AxisPicker({ axes, selected, onChange, locale, colors }: AxisPickerProps) {
  return (
    <View style={styles.list}>
      {axes.map((axis) => {
        const checked = selected.includes(axis.id);
        const name = localize(axis.name, locale);
        const description = localize(axis.description, locale);
        return (
          <Pressable
            key={axis.id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked }}
            aria-checked={checked}
            accessibilityLabel={name}
            accessibilityHint={description}
            onPress={() => onChange(toggleAxis(axes, selected, axis.id))}
            style={[
              styles.row,
              {
                backgroundColor: colors.surface,
                borderColor: checked ? colors.primary : colors.border,
              },
            ]}
          >
            <View
              style={[
                styles.box,
                {
                  borderColor: checked ? colors.primary : colors.textMuted,
                  backgroundColor: checked ? colors.primary : 'transparent',
                },
              ]}
            />
            <View style={styles.text}>
              <Text style={[styles.name, { color: colors.text }]}>{name}</Text>
              <Text style={[styles.description, { color: colors.textMuted }]}>{description}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: 4 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 16,
    borderRadius: 8,
    borderWidth: 1,
  },
  box: { width: 18, height: 18, borderRadius: 4, borderWidth: 2 },
  text: { flex: 1, gap: 2 },
  name: { fontSize: 16 },
  description: { fontSize: 13 },
});
