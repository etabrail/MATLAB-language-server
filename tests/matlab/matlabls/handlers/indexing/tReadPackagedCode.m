% Copyright 2026 The MathWorks, Inc.
classdef tReadPackagedCode < matlab.unittest.TestCase
    properties (Access = private)
        TempDir (1, :) char = ''
    end

    methods (TestClassSetup)
        function setup (testCase)
            matlabDir = fullfile(fileparts(mfilename('fullpath')), '..', '..', '..', '..', '..', 'matlab');
            addpath(matlabDir);
            testCase.addTeardown(@() rmpath(matlabDir));

            testCase.TempDir = tempname;
            mkdir(testCase.TempDir);
            testCase.addTeardown(@() rmdir(testCase.TempDir, 's'));
        end
    end

    methods (Test)
        function testReturnsCodeWhichMentionsTheIdentifier (testCase)
            livePath = fullfile(testCase.TempDir, 'live.mlx');
            writePackage(livePath, sprintf('result = helper(2);\nhelperTwo = 1;'));
            brokenPath = fullfile(testCase.TempDir, 'broken.mlapp');
            writeText(brokenPath, 'result = helper(2);');

            found = matlabls.handlers.indexing.readPackagedCode({livePath, brokenPath}, 'helper');
            testCase.verifyEqual(found{1}.filePath, livePath);
            testCase.verifySubstring(found{1}.code, 'result = helper(2);');
            testCase.verifyNotEmpty(found{2}.errorInfo);

            % a longer identifier which contains the name is no mention
            other = matlabls.handlers.indexing.readPackagedCode(livePath, 'helperT');
            testCase.verifyFalse(isfield(other{1}, 'code'));
        end
    end
end

function writePackage (packagePath, code)
    % Writes a minimal package, which needs no display (unlike the Live Editor).
    root = tempname;
    mkdir(fullfile(root, '_rels'));
    mkdir(fullfile(root, 'matlab'));
    cleanupObj = onCleanup(@() rmdir(root, 's'));

    writeText(fullfile(root, '[Content_Types].xml'), [ ...
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' ...
        '<Default ContentType="application/vnd.openxmlformats-package.relationships+xml" Extension="rels"/>' ...
        '<Default ContentType="application/vnd.mathworks.matlab.code.document+xml" Extension="xml"/></Types>']);
    writeText(fullfile(root, '_rels', '.rels'), [ ...
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' ...
        '<Relationship Id="rId1" Target="matlab/document.xml" ' ...
        'Type="http://schemas.mathworks.com/matlab/code/2013/relationships/document"/></Relationships>']);
    writeText(fullfile(root, 'matlab', 'document.xml'), [ ...
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>' ...
        '<w:pPr><w:pStyle w:val="code"/></w:pPr><w:r><w:t><![CDATA[' code ']]></w:t></w:r></w:p></w:body></w:document>']);

    % zip appends the extension .zip to other names
    zip([packagePath '.zip'], {'[Content_Types].xml', '_rels/.rels', 'matlab/document.xml'}, root);
    movefile([packagePath '.zip'], packagePath);
end

function writeText (filePath, text)
    fid = fopen(filePath, 'w');
    assert(fid ~= -1, 'Unable to open file for writing: %s', filePath);
    cleanupObj = onCleanup(@() fclose(fid));
    fwrite(fid, text, 'char');
end
