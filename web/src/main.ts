import { bootstrapApplication } from '@angular/platform-browser';
import { Shell } from './app/shell/shell';

bootstrapApplication(Shell).catch((error: unknown) => console.error(error));
