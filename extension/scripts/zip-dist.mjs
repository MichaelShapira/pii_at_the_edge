#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
execSync(`cd dist && zip -r ../extension-${pkg.version}.zip .`, { stdio: 'inherit' });
