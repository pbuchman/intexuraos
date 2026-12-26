import { AlertCircle, Settings, Wrench, Timer, Activity, XCircle, Ban } from 'lucide-react';
import type { ApiError } from './apiClient.js';

export type ErrorSeverity = 'info' | 'warning' | 'error';

export interface ErrorConfig {
  icon: React.ComponentType<{ className?: string }>;
  iconColor: string;
  bgColor: string;
  borderColor: string;
  title: string;
  getMessage: (error: ApiError) => string;
  severity: ErrorSeverity;
  showDetails: boolean;
  primaryAction?: ErrorAction;
  secondaryAction?: ErrorAction;
}

export type ErrorAction = {
  label: string;
  variant: 'primary' | 'secondary' | 'danger';
} & (
  | { action: 'navigate'; navigateTo: string }
  | { action: 'retry' | 'close' }
);

const ERROR_CONFIGS: Record<string, Omit<ErrorConfig, 'getMessage'> & { message: string }> = {
  WORKER_NOT_CONFIGURED: {
    icon: Settings,
    iconColor: 'text-amber-600 dark:text-amber-400',
    bgColor: 'bg-amber-50 dark:bg-amber-900/30',
    borderColor: 'border-amber-200 dark:border-amber-800',
    title: 'Workers not configured',
    message: 'Please configure at least one worker before submitting code tasks.',
    severity: 'warning',
    showDetails: false,
    primaryAction: { label: 'Configure workers', variant: 'primary', action: 'navigate', navigateTo: '/settings/workers' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
  INVALID_WORKER: {
    icon: Ban,
    iconColor: 'text-red-600 dark:text-red-400',
    bgColor: 'bg-red-50 dark:bg-red-900/30',
    borderColor: 'border-red-200 dark:border-red-800',
    title: 'Invalid worker',
    message: 'The selected worker is not configured or enabled.',
    severity: 'error',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'secondary', action: 'retry' },
    secondaryAction: { label: 'View workers', variant: 'secondary', action: 'navigate', navigateTo: '/settings/workers' },
  },
  WORKER_UNHEALTHY: {
    icon: Activity,
    iconColor: 'text-red-600 dark:text-red-400',
    bgColor: 'bg-red-50 dark:bg-red-900/30',
    borderColor: 'border-red-200 dark:border-red-800',
    title: 'Worker unhealthy',
    message: 'The selected worker is currently unavailable.',
    severity: 'error',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'secondary', action: 'retry' },
    secondaryAction: { label: 'View workers', variant: 'secondary', action: 'navigate', navigateTo: '/settings/workers' },
  },
  MISCONFIGURED: {
    icon: Wrench,
    iconColor: 'text-amber-600 dark:text-amber-400',
    bgColor: 'bg-amber-50 dark:bg-amber-900/30',
    borderColor: 'border-amber-200 dark:border-amber-800',
    title: 'Service unavailable',
    message: 'The code agent service is temporarily unavailable.',
    severity: 'warning',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'primary', action: 'retry' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
  RATE_LIMITED: {
    icon: Timer,
    iconColor: 'text-amber-600 dark:text-amber-400',
    bgColor: 'bg-amber-50 dark:bg-amber-900/30',
    borderColor: 'border-amber-200 dark:border-amber-800',
    title: 'Rate limited',
    message: 'You have exceeded the rate limit. Please wait before submitting more tasks.',
    severity: 'warning',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'primary', action: 'retry' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
  TIMEOUT: {
    icon: Timer,
    iconColor: 'text-amber-600 dark:text-amber-400',
    bgColor: 'bg-amber-50 dark:bg-amber-900/30',
    borderColor: 'border-amber-200 dark:border-amber-800',
    title: 'Request timed out',
    message: 'The request took too long to complete. Please check your connection and try again.',
    severity: 'warning',
    showDetails: false,
    primaryAction: { label: 'Try again', variant: 'primary', action: 'retry' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
  INTERNAL_ERROR: {
    icon: AlertCircle,
    iconColor: 'text-red-600 dark:text-red-400',
    bgColor: 'bg-red-50 dark:bg-red-900/30',
    borderColor: 'border-red-200 dark:border-red-800',
    title: 'Something went wrong',
    message: 'An unexpected error occurred. Please try again.',
    severity: 'error',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'primary', action: 'retry' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
  INVALID_REQUEST: {
    icon: XCircle,
    iconColor: 'text-red-600 dark:text-red-400',
    bgColor: 'bg-red-50 dark:bg-red-900/30',
    borderColor: 'border-red-200 dark:border-red-800',
    title: 'Invalid Request',
    message: 'The request contains invalid data.',
    severity: 'error',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'primary', action: 'retry' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
  UNKNOWN: {
    icon: AlertCircle,
    iconColor: 'text-red-600 dark:text-red-400',
    bgColor: 'bg-red-50 dark:bg-red-900/30',
    borderColor: 'border-red-200 dark:border-red-800',
    title: 'Error',
    message: 'An unknown error occurred.',
    severity: 'error',
    showDetails: true,
    primaryAction: { label: 'Try again', variant: 'primary', action: 'retry' },
    secondaryAction: { label: 'Cancel', variant: 'secondary', action: 'close' },
  },
};

export function getErrorConfig(error: ApiError): ErrorConfig {
  const config = ERROR_CONFIGS[error.code] ?? ERROR_CONFIGS['UNKNOWN'];
  if (config === undefined) {
    // Should never happen since UNKNOWN is always defined
    throw new Error('No error config found');
  }

  const { message, ...styleAndActions } = config;
  return { ...styleAndActions, getMessage: () => message };
}
