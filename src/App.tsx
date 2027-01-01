import { useEffect } from 'react';
import './App.css';
import { useAuth } from './hooks/useAuth';
import { useTheme } from './hooks/useTheme';
import { usePullRequests } from './hooks/usePullRequests';
import { Login } from './components/Login';
import { PasswordSetup } from './components/PasswordSetup';
import { PasswordEntry } from './components/PasswordEntry';
import { Dashboard } from './components/Dashboard';

function App() {
    const {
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
    } = useAuth();

    const { theme, handleThemeChange } = useTheme();

    // Update a data attribute on <html> so CSS can size the popup per-screen (helps Firefox)
    const showLoadingScreen =
        authState === 'initializing' ||
        (authState === 'authenticated' && isSubmitting);
    useEffect(() => {
        const screen = showLoadingScreen
            ? 'loading'
            : authState === 'authenticated'
              ? 'prlist'
              : 'auth';
        document.documentElement.setAttribute('data-screen', screen);
    }, [showLoadingScreen, authState]);

    if (authState === 'initializing') return <PopupLoading />;

    if (authState === 'login-needed') {
        return (
            <Login
                token={token}
                setToken={setToken}
                handleTokenSubmit={handleTokenSubmit}
                tokenError={tokenError}
                isSubmitting={isSubmitting}
            />
        );
    }

    if (authState === 'password-setup') {
        return (
            <PasswordSetup
                password={password}
                setPassword={setPassword}
                confirmPassword={confirmPassword}
                setConfirmPassword={setConfirmPassword}
                rememberPassword={rememberPassword}
                setRememberPassword={setRememberPassword}
                handlePasswordSetup={handlePasswordSetup}
                passwordError={passwordError}
                isSubmitting={isSubmitting}
                onBack={() => {
                    setToken('');
                    // We need to reset auth state in useAuth, but for now we can just reload or handle it there
                    // Ideally useAuth should expose a reset function or setAuthState
                    window.location.reload();
                }}
            />
        );
    }

    if (authState === 'password-entry') {
        return (
            <PasswordEntry
                password={password}
                setPassword={setPassword}
                rememberPassword={rememberPassword}
                setRememberPassword={setRememberPassword}
                handlePasswordEntry={handlePasswordEntry}
                passwordError={passwordError}
                isSubmitting={isSubmitting}
                handleReset={handleReset}
            />
        );
    }

    return (
        <AuthenticatedDashboard
            password={password}
            previewPort={previewPort}
            theme={theme}
            handleThemeChange={handleThemeChange}
            handleSignOut={handleSignOut}
            isSigningOut={isSubmitting}
        />
    );
}

function AuthenticatedDashboard({
    password,
    previewPort,
    theme,
    handleThemeChange,
    handleSignOut,
    isSigningOut,
}: Pick<
    React.ComponentProps<typeof Dashboard>,
    'theme' | 'handleThemeChange' | 'handleSignOut'
> & {
    password: string;
    previewPort?: string;
    isSigningOut: boolean;
}) {
    const {
        pullRequests,
        filteredPRs,
        lastSuccessfulRefreshAt,
        previousQueryResults,
        previewId,
        progress,
        cancelRefresh,
        searchHold,
        decideSearch,
        searchTerm,
        isLoading: isPRLoading,
        isQueryBusy,
        isHydrating,
        isInitialLoading,
        filterState,
        sortOption,
        customQuery,
        customQueryInput,
        queryError,
        setCustomQueryInput,
        isCustomQueryActive,
        notificationsEnabled,
        globalError,
        setGlobalError,
        handleFilterChange,
        handleSortChange,
        handleResetFilters,
        handleSearch,
        handleSaveCustomQuery,
        handleResetCustomQuery,
        handleToggleNotifications,
        refreshPullRequests,
        toggleHidePR,
        pendingHiddenIds,
        groupingPreferences,
        handleGroupingModeChange,
        handleRepositoryToggle,
        handleRepositoriesCollapsed,
    } = usePullRequests(password, 'authenticated', previewPort);

    if (isSigningOut) return <PopupLoading />;

    return (
        <Dashboard
            groupingPreferences={groupingPreferences}
            handleGroupingModeChange={handleGroupingModeChange}
            handleRepositoryToggle={handleRepositoryToggle}
            handleRepositoriesCollapsed={handleRepositoriesCollapsed}
            globalError={globalError}
            setGlobalError={setGlobalError}
            theme={theme}
            handleThemeChange={handleThemeChange}
            notificationsEnabled={notificationsEnabled}
            handleToggleNotifications={handleToggleNotifications}
            isInitialLoading={isInitialLoading}
            isHydrating={isHydrating}
            isLoading={isPRLoading}
            isQueryBusy={isQueryBusy}
            refreshPullRequests={refreshPullRequests}
            previousQueryResults={previousQueryResults}
            previewId={previewId}
            progress={progress}
            cancelRefresh={cancelRefresh}
            searchHold={searchHold}
            decideSearch={decideSearch}
            lastSuccessfulRefreshAt={lastSuccessfulRefreshAt}
            handleSignOut={handleSignOut}
            filterState={filterState}
            handleFilterChange={handleFilterChange}
            handleSortChange={handleSortChange}
            handleResetFilters={handleResetFilters}
            sortOption={sortOption}
            customQueryInput={customQueryInput}
            queryError={queryError}
            setCustomQueryInput={setCustomQueryInput}
            handleSaveCustomQuery={handleSaveCustomQuery}
            handleResetCustomQuery={handleResetCustomQuery}
            isCustomQueryActive={isCustomQueryActive}
            customQuery={customQuery}
            handleSearch={handleSearch}
            searchTerm={searchTerm}
            filteredPRs={filteredPRs}
            pullRequests={pullRequests}
            toggleHidePR={toggleHidePR}
            pendingHiddenIds={pendingHiddenIds}
        />
    );
}

function PopupLoading() {
    return (
        <div className="flex items-center justify-center min-h-[400px] p-4">
            <div className="flex flex-col items-center space-y-4">
                <div className="w-12 h-12 rounded-full border-4 border-primary border-t-transparent animate-spin"></div>
                <p className="text-muted-foreground">Loading PR Tracker...</p>
            </div>
        </div>
    );
}

export default App;
