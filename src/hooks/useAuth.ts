import { useState, useEffect } from 'react';
import browser from 'webextension-polyfill';
import type { PreviewSubscription } from '../refreshPreview';
import {
    encryptToken,
    validatePassword as validatePasswordService,
    hasStoredToken,
    hasEncryptionSetup,
} from '../services/secureStorage';
import { persistGitHubRateLimitCooldown } from '../background/githubRateLimit';
import { analyzeGitHubHttpError } from '../utils/githubApiError';
import { formatGitHubCooldownTime } from '../utils/githubRateLimit';

export type AuthState =
    | 'initializing'
    | 'login-needed'
    | 'password-setup'
    | 'password-entry'
    | 'authenticated';

export function useAuth() {
    const [token, setToken] = useState<string>('');
    const [password, setPassword] = useState<string>('');
    const [confirmPassword, setConfirmPassword] = useState<string>('');
    const [rememberPassword, setRememberPassword] = useState<boolean>(false);
    const [authState, setAuthState] = useState<AuthState>('initializing');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [tokenError, setTokenError] = useState<string>('');
    const [passwordError, setPasswordError] = useState<string>('');
    const [previewPort, setPreviewPort] = useState<string>();

    useEffect(() => {
        let current = true;
        const initializeApp = async () => {
            try {
                // First check if we have a remembered password
                const rememberedPasswordResponse =
                    (await browser.runtime.sendMessage({
                        type: 'GET_REMEMBERED_PASSWORD',
                    })) as {
                        hasRememberedPassword: boolean;
                        password?: string;
                        previewPort?: string;
                    };
                if (!current) return;

                if (
                    rememberedPasswordResponse &&
                    rememberedPasswordResponse.hasRememberedPassword &&
                    rememberedPasswordResponse.password
                ) {
                    console.log('Found remembered password, auto-signing in');
                    setPassword(rememberedPasswordResponse.password);
                    setPreviewPort(rememberedPasswordResponse.previewPort);
                    setAuthState('authenticated');

                    return;
                }

                const isEncryptionSetup = await hasEncryptionSetup();
                const hasToken = await hasStoredToken();
                if (!current) return;

                if (!hasToken) {
                    setAuthState('login-needed');
                } else if (!isEncryptionSetup) {
                    setAuthState('password-setup');
                } else {
                    setAuthState('password-entry');
                }
            } catch (error) {
                if (!current) return;
                console.error('Error initializing app:', error);
                setPasswordError(
                    'Unable to restore the session. Please try signing in again.'
                );
                setAuthState('password-entry');
            }
        };

        void initializeApp();
        return () => {
            current = false;
        };
    }, []);

    const validateToken = async (tokenToCheck: string) => {
        let response: Response;
        try {
            response = await fetch('https://api.github.com/user', {
                headers: {
                    Authorization: `token ${tokenToCheck}`,
                    Accept: 'application/vnd.github.v3+json',
                },
            });
        } catch (error) {
            console.error(
                'Error reaching GitHub during token validation:',
                error
            );
            setTokenError(
                'Unable to reach GitHub. Check your connection and try again.'
            );
            return false;
        }

        try {
            if (!response.ok) {
                const errorInfo = await analyzeGitHubHttpError(response);
                if (errorInfo.isRateLimit) {
                    if (errorInfo.rateLimit) {
                        try {
                            await persistGitHubRateLimitCooldown(
                                errorInfo.rateLimit
                            );
                        } catch (error) {
                            console.error(
                                'Error persisting GitHub rate-limit cooldown:',
                                error
                            );
                        }

                        const retryTime = formatGitHubCooldownTime(
                            errorInfo.rateLimit.nextAllowedAt
                        );
                        throw new Error(
                            `GitHub is rate limiting requests. Please try again after ${retryTime}.`
                        );
                    }

                    throw new Error(
                        'GitHub is temporarily rate limiting requests. Please try again shortly.'
                    );
                }

                if (response.status === 401) {
                    throw new Error(
                        'Invalid GitHub token. Please check the token and try again.'
                    );
                }

                if (response.status === 403) {
                    throw new Error(
                        'GitHub rejected this request. Check that the token has the required permissions.'
                    );
                }

                if (response.status >= 500) {
                    throw new Error(
                        'GitHub is temporarily unavailable. Please try again.'
                    );
                }

                throw new Error(
                    `GitHub could not validate this token (status ${response.status}). Please try again.`
                );
            }

            const scopes =
                response.headers
                    .get('x-oauth-scopes')
                    ?.split(',')
                    .map((s) => s.trim()) || [];
            if (!scopes.includes('repo')) {
                throw new Error(
                    'Token needs "repo" scope. Please generate a new token with repo access.'
                );
            }

            return true;
        } catch (error) {
            if (error instanceof Error) {
                setTokenError(error.message);
            } else {
                setTokenError(
                    'Unable to validate the GitHub token. Please try again.'
                );
            }
            return false;
        }
    };

    const handleTokenSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (isSubmitting) return;
        setIsSubmitting(true);
        setTokenError('');

        try {
            if (await validateToken(token)) {
                setAuthState('password-setup');
            }
        } finally {
            setIsSubmitting(false);
        }
    };

    const unlockSession = async () => {
        const accepted = (await browser.runtime.sendMessage({
            type: 'SET_PASSWORD',
            password,
            remember: rememberPassword,
            includePreviewPort: true,
        })) as PreviewSubscription | boolean;
        if (
            accepted !== true &&
            (!accepted || typeof accepted.previewPort !== 'string')
        )
            throw new Error('Background did not accept the password session');
        setPreviewPort(accepted === true ? undefined : accepted.previewPort);
        setAuthState('authenticated');
    };

    const handlePasswordSetup = async (e: React.FormEvent) => {
        e.preventDefault();
        if (isSubmitting) return;
        setPasswordError('');

        if (password.length < 8) {
            setPasswordError('Password must be at least 8 characters long');
            return;
        }

        if (password !== confirmPassword) {
            setPasswordError('Passwords do not match');
            return;
        }

        setIsSubmitting(true);
        try {
            await encryptToken(token, password);

            await unlockSession();
        } catch (error) {
            console.error('Error setting up password:', error);
            setPasswordError('Error setting up encryption. Please try again.');
        } finally {
            setIsSubmitting(false);
        }
    };

    const handlePasswordEntry = async (e: React.FormEvent) => {
        e.preventDefault();
        if (isSubmitting) return;
        setPasswordError('');

        if (!password) {
            setPasswordError('Please enter your password');
            return;
        }

        setIsSubmitting(true);
        try {
            const isValid = await validatePasswordService(password);
            if (!isValid) {
                setPasswordError('Incorrect password');
                return;
            }

            await unlockSession();
        } catch (error) {
            console.error('Error validating password:', error);
            setPasswordError('Error validating password. Please try again.');
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleSignOut = async () => {
        setIsSubmitting(true);
        try {
            const locked = await browser.runtime.sendMessage({
                type: 'CLEAR_SESSION',
            });
            if (locked !== true) {
                throw new Error('Background session lock did not complete');
            }

            setToken('');
            setPassword('');
            setPreviewPort(undefined);
            setConfirmPassword('');
            setAuthState('password-entry');
        } catch (error) {
            console.error('Error signing out:', error);
        }
        setIsSubmitting(false);
    };

    const handleReset = async (): Promise<boolean> => {
        try {
            const reset = await browser.runtime.sendMessage({
                type: 'RESET_ACCOUNT',
            });
            if (reset !== true) {
                throw new Error('Background account reset did not complete');
            }

            setToken('');
            setPassword('');
            setPreviewPort(undefined);
            setConfirmPassword('');
            setAuthState('login-needed');
            return true;
        } catch (error) {
            console.error('Error resetting app:', error);
            return false;
        }
    };

    return {
        token,
        setToken,
        password,
        setPassword,
        confirmPassword,
        setConfirmPassword,
        rememberPassword,
        setRememberPassword,
        authState,
        previewPort,
        isSubmitting,
        tokenError,
        passwordError,
        handleTokenSubmit,
        handlePasswordSetup,
        handlePasswordEntry,
        handleSignOut,
        handleReset,
    };
}
