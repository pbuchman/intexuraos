import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/services/apiClient.js';
import { TaskErrorModal } from '../TaskErrorModal.js';

const timeoutError = new ApiError('TIMEOUT', 'Request timed out', 504);

const initialUrl = window.location.href;

function renderTaskErrorModal(props: ComponentProps<typeof TaskErrorModal>): void {
  window.history.replaceState(null, '', '/#/code-tasks');
  render(
    <HashRouter>
      <Routes>
        <Route path="/code-tasks" element={<TaskErrorModal {...props} />} />
        <Route path="/settings/workers" element={<Navigate to="/settings/code" replace />} />
        <Route path="/settings/code" element={<h1>Worker settings</h1>} />
      </Routes>
    </HashRouter>
  );
}

describe('TaskErrorModal actions', () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', initialUrl);
  });

  it('retries when Try again is clicked and a callback is provided', () => {
    const onRetry = vi.fn();
    const onClose = vi.fn();
    renderTaskErrorModal({ isOpen: true, error: timeoutError, onClose, onRetry });

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(onRetry).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the dialog open when Try again is clicked without a callback', () => {
    const onClose = vi.fn();
    renderTaskErrorModal({ isOpen: true, error: timeoutError, onClose });

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it.each(['Cancel', 'Close'])('calls onClose when %s is clicked', (button) => {
    const onClose = vi.fn();
    const onRetry = vi.fn();
    renderTaskErrorModal({ isOpen: true, error: timeoutError, onClose, onRetry });

    fireEvent.click(screen.getByRole('button', { name: button }));

    expect(onClose).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each([
    ['Configure workers', 'WORKER_NOT_CONFIGURED'],
    ['View workers', 'INVALID_WORKER'],
  ])('opens the worker settings route through %s', async (button, code) => {
    const onClose = vi.fn();
    const onRetry = vi.fn();
    renderTaskErrorModal({
      isOpen: true,
      error: new ApiError(code, 'Worker unavailable', 503),
      onClose,
      onRetry,
    });

    fireEvent.click(screen.getByRole('button', { name: button }));

    expect(await screen.findByRole('heading', { name: 'Worker settings' })).toBeVisible();
    expect(window.location.hash).toBe('#/settings/code');
    expect(onClose).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
  });
});
