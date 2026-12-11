import React, { forwardRef } from 'react';
import { handleNumberInputWheel } from '../hooks/usePreventNumberInputScroll';

export interface NumberInputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  preventWheelChange?: boolean;
}

/**
 * Reusable NumberInput component that prevents mouse wheel scroll increment/decrement
 * when focused, while preserving all native HTML input attributes.
 */
export const NumberInput = forwardRef<HTMLInputElement, NumberInputProps>(
  ({ preventWheelChange = true, onWheel, ...props }, ref) => {
    const onWheelHandler = (e: React.WheelEvent<HTMLInputElement>) => {
      if (preventWheelChange) {
        handleNumberInputWheel(e);
      }
      onWheel?.(e);
    };

    return (
      <input
        ref={ref}
        type="number"
        onWheel={onWheelHandler}
        {...props}
      />
    );
  }
);

NumberInput.displayName = 'NumberInput';
export default NumberInput;
