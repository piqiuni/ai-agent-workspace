import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, StyleSheet } from 'react-native';
import { COMPOSER_KEYBOARD_CONTRACT, keyboardBehaviorFor } from './keyboardContract';

export function ComposerKeyboardFrame({
  children,
  composer,
}: {
  readonly children: ReactNode;
  readonly composer: ReactNode;
}) {
  return (
    <KeyboardAvoidingView
      style={styles.frame}
      behavior={keyboardBehaviorFor(Platform.OS)}
      keyboardVerticalOffset={COMPOSER_KEYBOARD_CONTRACT.keyboardVerticalOffset}
      testID="composer-keyboard-frame"
    >
      {children}
      {composer}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  frame: {
    flex: 1,
  },
});
