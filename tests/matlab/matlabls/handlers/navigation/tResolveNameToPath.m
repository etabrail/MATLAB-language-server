% Copyright 2025 The MathWorks, Inc.
classdef tResolveNameToPath < matlab.unittest.TestCase
    methods (TestClassSetup)
        function setup (~)
            % Add function under test to path
            addpath("../../../../../matlab");

            % Note: The testData directory is not added to the path in setup
            % in order to test cases when it IS and IS NOT on the path.
        end
    end

    methods (Test)
        function testBatchResolvesMissesInEachPackageRoot(testCase)
            testCase.applyFixture(matlab.unittest.fixtures.WorkingFolderFixture);
            current = pwd;
            roots = {fullfile(current, 'left'), fullfile(current, 'right')};
            for k = 1:2
                mkdir(fullfile(roots{k}, '+pkg'));
                f = fopen(fullfile(roots{k}, 'localGain.m'), 'w');
                fprintf(f, 'function y = localGain(x)\ny = x;\nend\n');
                fclose(f);
            end
            rehash;
            left = fullfile(roots{1}, '+pkg', 'first.m');
            right = fullfile(roots{2}, '+pkg', 'second.m');
            first = fullfile(roots{1}, 'localGain.m');
            second = fullfile(roots{2}, 'localGain.m');
            batch = @matlabls.handlers.navigation.resolveNamesToPaths;

            items = struct('name', 'localGain', 'contextFile', {right, left, right, ''});
            result = jsondecode(batch(jsonencode(items)));
            testCase.verifyEqual(result.paths(:), {second; first; second; ''});
            testCase.verifyEqual(result.errors(:), repmat({''}, 4, 1));
            testCase.verifyEqual(pwd, current);

            items(2).name = 'parula';
            items(4).name = 'noSuchBatchFunction';
            result = jsondecode(batch(jsonencode(items)));
            testCase.verifyEqual(result.paths(:), {second; which('parula'); second; ''});
            testCase.verifyEqual(result.errors(:), repmat({''}, 4, 1));
            testCase.verifyEqual(pwd, current);
        end

        function testVerifiedNeighbors(testCase)
            testCase.applyFixture(matlab.unittest.fixtures.WorkingFolderFixture);
            for k = 1:130
                id = sprintf('trial%03d', k);
                f = fopen([id '.m'], 'w');
                fprintf(f, 'function y = %s(x)\ny = 2*x;\nend\n', id);
                fclose(f);
            end
            fclose(fopen('trial050 extra.m', 'w'));
            rehash;
            seen = {};
            groups = 0;
            for k = 1:130
                id = sprintf('trial%03d', k);
                target = fullfile(pwd, [id '.m']);
                if any(strcmp(target, seen))
                    continue;
                end
                groups = groups + 1;
                others = matlabls.handlers.navigation.verifiedNeighbors(id, 64);
                testCase.verifyLessThanOrEqual(numel(others), 63);
                testCase.verifyFalse(any(strcmp(target, others)));
                for j = 1:numel(others)
                    [~, name] = fileparts(others{j});
                    testCase.verifyTrue(isvarname(name));
                    testCase.verifyEqual(others{j}, matlabls.handlers.navigation.resolveNameToPath(name, ''));
                end
                seen = [seen, {target}, others]; %#ok<AGROW>
            end
            testCase.verifyEqual(groups, 3);
            testCase.verifyEqual(numel(unique(seen)), 130);
            testCase.verifyEqual(numel(seen), 130);
        end

        % Test a file which ships with MATLAB
        function testResolveNameToShippingFunction (testCase)
            name = "parula";
            contextFile = strcat(mfilename("fullpath"), ".m");

            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);
            testCase.assertTrue(startsWith(result, matlabroot));
            testCase.assertSubstring(result, name);
        end

        % Test a built-in which ships with MATLAB
        function testResolveNameWithBuiltIn (testCase)
            name = "disp";
            contextFile = strcat(mfilename("fullpath"), ".m");

            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);

            if isMATLABReleaseOlderThan("R2025a")
                testCase.assertTrue(startsWith(result, matlabroot));
                testCase.assertSubstring(result, name);
            else
                % Help text .m files are no longer shipped with MATLAB in 25a.
                % In this case, resolveNameToPath should return an empty char vector.
                testCase.assertEmpty(result);
            end
        end

        % Test a user-defined function which is located on the path
        function testResolveNameToUserFunctionOnPath (testCase)
            name = "myHelperFunction";
            contextFile = strcat(mfilename("fullpath"), ".m");

            % Case 1: Function should not be found prior to adding to path
            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);
            testCase.assertEmpty(result);

            % Case 2: Function should be found after adding to path
            pathToAdd = fullfile(pwd, "testData");
            addpath(pathToAdd);

            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);
            expected = fullfile(pwd, "testData", "myHelperFunction.m");
            testCase.assertTrue(strcmp(result, expected));

            % Cleanup
            rmpath(pathToAdd);
        end

        % Test a user-defined function which is in the same directory as the context file
        function testResolveNameToUserFunctionNotOnPath (testCase)
            name = "myHelperFunction";

            % Case 1: Function should not be found when context file is not in the same folder
            contextFile = strcat(mfilename("fullpath"), ".m");

            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);
            testCase.assertEmpty(result);

            % Case 2: Function should be found when context file is in the same folder
            contextFile = fullfile(pwd, "testData", "testScript.m");

            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);            
            expected = fullfile(pwd, "testData", "myHelperFunction.m");
            testCase.assertTrue(strcmp(result, expected));
        end

        % Test that a nonexistent function is not found
        function testResolveNameToNonexistentFunction (testCase)
            name = "__nonexistent_function123_";
            contextFile = strcat(mfilename("fullpath"), ".m");

            result = matlabls.handlers.navigation.resolveNameToPath(name, contextFile);
            testCase.assertEmpty(result);
        end
    end
end
