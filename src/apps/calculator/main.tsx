import { startApp } from '@/sdk/start';
import { windowLaunch } from '@/shared/launch';
import { Calculator, CalculatorPanelWindow } from './Calculator';
import { toolWindowOf } from './calculator/toolWindows';

void startApp(() => {
  const panel = toolWindowOf(windowLaunch().params);
  return panel ? <CalculatorPanelWindow kind={panel} /> : <Calculator />;
});
