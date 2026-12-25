import type { ComponentProps } from 'react';
import { cn } from '@/src/lib/utils';

export function Checkbox({
    className,
    ...props
}: Omit<ComponentProps<'input'>, 'type' | 'className'> & {
    className?: string;
}) {
    return (
        <>
            <input {...props} type="checkbox" className="sr-only" />
            <svg
                aria-hidden="true"
                className={cn(
                    'popup-filter-check size-4 shrink-0 rounded border',
                    className
                )}
                viewBox="0 0 14 14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
            >
                <path
                    className="checkbox-tick"
                    pathLength="1"
                    d="M3 7l2.6 2.6L11 4.5"
                />
                <path className="checkbox-mixed" d="M3.5 7h7" />
            </svg>
        </>
    );
}
