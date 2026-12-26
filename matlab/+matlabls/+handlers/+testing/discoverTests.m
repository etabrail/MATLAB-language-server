function result = discoverTests(paths, mode)
    %DISCOVERTESTS Discover MATLAB unit tests from files or folders.
    %   paths - string array of file/folder paths
    %   mode  - 'file' or 'folder'
    %
    % Returns a struct with fields:
    %   names           - cell array of test name strings
    %   filenames       - cell array of file path strings
    %   procedureNames  - cell array of method name strings
    %   testParentNames - cell array of class name strings
    %   parameterizations - cell array of parameterization strings
    %   error           - '' on success, error message on failure
    %   warning         - '' if no warnings, otherwise warning text from MATLAB

    % Copyright 2026 The MathWorks, Inc.

    [prevWarnMsg, prevWarnId] = lastwarn;
    restoreWarn = onCleanup(@() lastwarn(prevWarnMsg, prevWarnId)); %#ok<NASGU>

    try
        lastwarn('');
        suites = cell(1, numel(paths));
        discoveryErrors = {};
        for i = 1:numel(paths)
            try
                if strcmp(mode, 'folder')
                    suites{i} = matlab.unittest.TestSuite.fromFolder(paths{i}, ...
                        'IncludingSubfolders', true);
                else
                    suites{i} = matlab.unittest.TestSuite.fromFile(paths{i});
                end
            catch ME
                suites{i} = matlab.unittest.TestSuite.empty;
                discoveryErrors{end + 1} = char(ME.message); %#ok<AGROW>
            end
        end
        suite = [suites{:}];

        % Before R2022a, TestSuite.fromFolder does not descend into namespace
        % ("+") folders, so supplement the suite with any namespaced tests.
        if strcmp(mode, 'folder') && isMATLABReleaseOlderThan('R2022a')
            suite = [suite, discoverNamespacedTests(paths)];
        end

        warnMsg = lastwarn;
        warnMsg = regexprep(warnMsg, '<a[^>]*>', '');
        warnMsg = strrep(warnMsg, '</a>', '');

        n = numel(suite);
        names = cell(1, n);
        filenames = cell(1, n);
        procedureNames = cell(1, n);
        testParentNames = cell(1, n);
        parameterizations = cell(1, n);

        for i = 1:n
            fullName = char(suite(i).Name);
            names{i} = fullName;
            procedureNames{i} = char(suite(i).ProcedureName);

            tc = suite(i).TestClass;
            if strlength(tc) > 0
                testParentNames{i} = char(tc);
                filenames{i} = matlabls.handlers.testing.qualifiedNameToPath(char(suite(i).BaseFolder), char(tc));
            else
                parts = strsplit(fullName, '/');
                testParentNames{i} = parts{1};
                filenames{i} = matlabls.handlers.testing.qualifiedNameToPath(char(suite(i).BaseFolder), parts{1});
            end

            paramTokens = regexp(fullName, '\(([^)]*)\)', 'tokens');
            if ~isempty(paramTokens)
                parameterizations{i} = strjoin(cellfun(@(t) t{1}, paramTokens, 'UniformOutput', false), ', ');
            else
                parameterizations{i} = '';
            end
        end

        result.names = names;
        result.filenames = filenames;
        result.procedureNames = procedureNames;
        result.testParentNames = testParentNames;
        result.parameterizations = parameterizations;
        if isempty(discoveryErrors)
            result.error = '';
        else
            result.error = strjoin(discoveryErrors, newline);
        end
        result.warning = warnMsg;
    catch ME
        result.names = {};
        result.filenames = {};
        result.procedureNames = {};
        result.testParentNames = {};
        result.parameterizations = {};
        result.error = ME.message;
        result.warning = '';
    end
end

function suite = discoverNamespacedTests(paths)
    % Build a suite from every test file within namespace ("+") folders under
    % the given paths, adding each file directly since fromFolder skips them
    % on releases before R2022a.
    suite = matlab.unittest.Test.empty(1, 0);
    seen = containers.Map('KeyType', 'char', 'ValueType', 'logical');
    for i = 1:numel(paths)
        nsFiles = dir(fullfile(paths{i}, '**', '+*', '**', '*.m'));
        for j = 1:numel(nsFiles)
            file = fullfile(nsFiles(j).folder, nsFiles(j).name);
            if isKey(seen, file)
                continue;
            end
            seen(file) = true;
            try
                suite = [suite, matlab.unittest.TestSuite.fromFile(file)]; %#ok<AGROW>
            catch
                % Skip unparseable or non-test files inside namespace folders
            end
        end
    end
end
